// House palette: four-on-the-floor kick, offbeat open hat, short-decay organ/sub bass, chorus stabs.
const D = (id, type, params) => ({ id, type, params })
const P = (id, patch, params) => ({ id, type: "dsl", patch, params })
const C = (id, order) => ({ id, order })
const V = (name, description, devices, chains) => ({ name, description, devices, chains })
const R = (summary, def, signatures) => ({ summary, default: def, signatures })

return {
  genre: "house",
  bpm: [120, 126],
  feel: "Steady 4/4 kick, offbeat open hat, bouncy offbeat bass and 7th/9th chord stabs with swing on percussion.",
  identity: [
    "Tight punchy 52–58 Hz kick with short body, offbeat open hat",
    "Short-decay organ or plucky saw bass sitting off the beat",
    "Plucky 7th/9th chord stabs through chorus + dotted-eighth delay",
  ],
  avoid: [
    "Trap-style slides or sub-bass pitch drops",
    "Lo-fi tape wobble and dusty low-pass on the whole mix",
    "Endless 8-bar saw pad with no rhythmic stabs",
  ],
  roles: {
    drums: R("Four-on-the-floor kick, offbeat open hat, closed hat/shaker", V("classic-house-kit",
      "Punchy 54 Hz kick, bright offbeat open hat, closed tick hat and a shaker-ready rim path.",
      [
        D("house-kick", "stock.drum", { mode: "kick", pitchHz: 54, pitchDecayMs: 62, bodyDecayMs: 135, noise: 0.18, noiseDecayMs: 26, toneHz: 1500, velPitch: 2, velDecay: 0.15 }),
        D("house-hat-open", "stock.drum", { mode: "hat", pitchHz: 7200, pitchDecayMs: 55, bodyDecayMs: 45, noise: 0.9, noiseDecayMs: 130, toneHz: 9800, velPitch: 1.5, velDecay: 0.2 }),
        D("house-hat-closed", "stock.drum", { mode: "hat", pitchHz: 8500, pitchDecayMs: 20, bodyDecayMs: 24, noise: 0.92, noiseDecayMs: 34, toneHz: 10500, velPitch: 1, velDecay: 0.15 }),
        D("house-clap", "stock.drum", { mode: "clap", pitchHz: 220, pitchDecayMs: 60, bodyDecayMs: 85, noise: 0.86, noiseDecayMs: 120, toneHz: 1700, velPitch: 1, velDecay: 0.2 }),
      ],
      [C("house-kick-chain", ["house-kick"]), C("house-hat-open-chain", ["house-hat-open"]), C("house-hat-closed-chain", ["house-hat-closed"]), C("house-clap-chain", ["house-clap"])]),
      [
        V("deep-house-shuffle", "Softer 50 Hz kick, longer open hat, DSL clap with tight spread and no 4/4 clap layer.",
          [
            D("house-kick-deep", "stock.drum", { mode: "kick", pitchHz: 50, pitchDecayMs: 72, bodyDecayMs: 160, noise: 0.12, noiseDecayMs: 22, toneHz: 1100, velDecay: 0.2 }),
            D("house-hat-open-long", "stock.drum", { mode: "hat", pitchHz: 6800, pitchDecayMs: 80, bodyDecayMs: 50, noise: 0.88, noiseDecayMs: 165, toneHz: 8800, velPitch: 2, velDecay: 0.25 }),
            P("house-clap-dsl", "clap", { cutoff: 1450, decay: 0.18, spread: 0.013, q: 2.0 }),
          ],
          [C("house-kick-chain", ["house-kick-deep"]), C("house-hat-open-chain", ["house-hat-open-long"]), C("house-clap-chain", ["house-clap-dsl"])]),
        V("tech-house-tick", "Tighter 58 Hz kick with clicky tone, short open hat and metallic closed ticks.",
          [
            D("house-kick-tick", "stock.drum", { mode: "kick", pitchHz: 58, pitchDecayMs: 48, bodyDecayMs: 110, noise: 0.24, noiseDecayMs: 20, toneHz: 2200, velDecay: 0.1 }),
            D("house-hat-tick", "stock.drum", { mode: "hat", pitchHz: 9000, pitchDecayMs: 16, bodyDecayMs: 18, noise: 0.85, noiseDecayMs: 28, toneHz: 11500, velPitch: 1, velDecay: 0.1 }),
            D("house-hat-metal", "stock.drum", { mode: "hat", pitchHz: 7600, pitchDecayMs: 48, bodyDecayMs: 30, noise: 0.6, noiseDecayMs: 110, toneHz: 9200, velPitch: 2, velDecay: 0.2 }),
            D("house-rim-sat", "stock.saturation", { mode: "soft", driveDb: 3, toneHz: 7000, outputDb: -1, mix: 0.6 }),
          ],
          [C("house-kick-chain", ["house-kick-tick"]), C("house-hat-chain", ["house-hat-tick"]), C("house-hat-open-chain", ["house-hat-metal", "house-rim-sat"])]),
      ]),
    bass: R("Short-decay offbeat bass; organ or plucky saw through gentle drive", V("short-organ-sub",
      "DSL organ-like pluck layered with a sine sub, short decay for offbeat bounce.",
      [
        D("house-bass-organ", "stock.synth", { waveform: "square", cutoffHz: 520, resonance: 0.28, attackS: 0.005, decayS: 0.17, sustain: 0.3, releaseS: 0.1, osc2Wave: "sine", osc2DetuneCents: 12, osc2Level: 0.45, subLevel: 0.3, filterEnvAmount: 700, filterDecayS: 0.14, filterSustain: 0.1 }),
        D("house-bass-sat", "stock.saturation", { mode: "soft", driveDb: 3, toneHz: 2400, outputDb: -1, mix: 0.7 }),
      ],
      [C("house-bass-chain", ["house-bass-organ", "house-bass-sat"])]),
      [
        V("plucky-saw-bass", "Resonant saw pluck with a short filter envelope and subtle sub.",
          [
            D("house-bass-saw", "stock.synth", { waveform: "saw", cutoffHz: 430, resonance: 0.42, attackS: 0.004, decayS: 0.15, sustain: 0.22, releaseS: 0.1, subLevel: 0.4, filterEnvAmount: 1100, filterDecayS: 0.12, filterSustain: 0.15, velCutoff: 600 }),
            D("house-bass-eq", "stock.eq", { hpHz: 38, lpHz: 3500, bellHz: 95, bellGainDb: 1.5, bellQ: 1.2 }),
          ],
          [C("house-bass-chain", ["house-bass-saw", "house-bass-eq"])]),
        V("rubber-808", "808-style round bass with a short decay and fold for tech-house bounce.",
          [
            P("house-bass-808", "808", { pitchDecay: 0.03, pitchDrop: 0.6, decay: 0.18, drive: 1.4 }),
            D("house-bass-tape", "stock.tape", { driveDb: 5, wowDepthMs: 0, wowRateHz: 0.5, flutterDepthMs: 0, flutterRateHz: 8, hissLevel: 0, toneHz: 3200 }),
          ],
          [C("house-bass-chain", ["house-bass-808", "house-bass-tape"])]),
      ]),
    keys: R("Plucky 7th/9th chord stabs through chorus and dotted delay", V("chorus-stab",
      "Square/saw stab with a quick filter decay through chorus and ping-pong dotted delay.",
      [
        D("house-stab", "stock.synth", { waveform: "saw", cutoffHz: 1500, resonance: 0.24, attackS: 0.012, decayS: 0.24, sustain: 0.3, releaseS: 0.22, osc2Wave: "square", osc2DetuneCents: 7, osc2Level: 0.35, unisonVoices: 2, unisonDetuneCents: 6, unisonSpread: 0.4, filterEnvAmount: 1500, filterDecayS: 0.2, filterSustain: 0.2 }),
        D("house-stab-chorus", "stock.chorus", { rateHz: 0.7, depthMs: 4, voices: 3, mix: 0.38, stereo: true }),
        D("house-stab-delay", "stock.delay", { time: "1/8.", feedback: 0.32, pingPong: true, hpHz: 320, lpHz: 4200, mix: 0.26 }),
      ],
      [C("house-keys-chain", ["house-stab", "house-stab-chorus", "house-stab-delay"])]),
      [
        V("gospel-organ-stab", "DSL tonewheel organ with key click, short release and rotary-ish chorus.",
          [
            P("house-organ", "organ", { sub: 0.5, quint: 0.32, octave: 0.55, tierce: 0.3, upper: 0.2, percussion: 0.6, click: 0.4, bright: 1.05, drive: 0.45, decay: 0.22 }),
            D("house-organ-chorus", "stock.chorus", { rateHz: 1.1, depthMs: 5.5, voices: 3, mix: 0.32, stereo: true }),
            D("house-organ-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 28, decayS: 1.5, dampingDb: 6, lowCutHz: 280, width: 1.2, mix: 0.2 }),
          ],
          [C("house-keys-chain", ["house-organ", "house-organ-chorus", "house-organ-plate"])]),
        V("deep-rhodes", "Warm FM/Rhodes keys with tremolo and light room for soulful house chords.",
          [
            P("house-rhodes", "rhodes_tine", { index: 2.1, decay: 1.5, bell: 0.35, bark: 0.3, tremRate: 4.2, tremDepth: 0.22, bright: 0.9 }),
            D("house-rhodes-delay", "stock.delay", { time: "1/8", feedback: 0.24, pingPong: true, hpHz: 300, lpHz: 3800, mix: 0.2 }),
          ],
          [C("house-keys-chain", ["house-rhodes", "house-rhodes-delay"])]),
      ]),
    lead: R("Bright vocal-ish or pluck motif, delay-thrown and sparse", V("vocal-stab-lead",
      "Breathy formant hook through chorus and punctuating delay.",
      [
        P("house-lead-vox", "formant_vox", { morph: 0.55, morphRate: 0.9, morphDepth: 0.28, breath: 0.18, formantQ: 6, vibrato: 0.007, attack: 0.03, release: 0.22 }),
        D("house-lead-chorus", "stock.chorus", { rateHz: 0.9, depthMs: 4, voices: 2, mix: 0.32, stereo: true }),
        D("house-lead-delay", "stock.delay", { time: "1/4", feedback: 0.34, pingPong: true, hpHz: 400, lpHz: 4200, mix: 0.24 }),
      ],
      [C("house-lead-chain", ["house-lead-vox", "house-lead-chorus", "house-lead-delay"])]),
      [
        V("classic-piano-riff", "Short chord-pluck riff with a filter envelope and piano-like decay.",
          [
            D("house-lead-piano", "stock.synth", { waveform: "triangle", cutoffHz: 2200, resonance: 0.18, attackS: 0.006, decayS: 0.32, sustain: 0.26, releaseS: 0.2, osc2Wave: "square", osc2DetuneCents: 12, osc2Level: 0.22, filterEnvAmount: 2100, filterDecayS: 0.28, filterSustain: 0.08 }),
            D("house-lead-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 22, decayS: 1.3, dampingDb: 7, lowCutHz: 350, width: 1.15, mix: 0.22 }),
          ],
          [C("house-lead-chain", ["house-lead-piano", "house-lead-plate"])]),
        V("acid-squelch-lead", "Resonant saw/sine square lead with filter envelope and delay for late-night drops.",
          [
            D("house-lead-acid", "stock.synth", { waveform: "saw", cutoffHz: 900, resonance: 0.72, attackS: 0.004, decayS: 0.2, sustain: 0.35, releaseS: 0.16, glideMs: 26, subLevel: 0.15, filterEnvAmount: 2600, filterDecayS: 0.24, filterSustain: 0.12, velCutoff: 900 }),
            D("house-lead-delay", "stock.delay", { time: "1/8t", feedback: 0.3, pingPong: true, hpHz: 450, lpHz: 4800, mix: 0.28 }),
          ],
          [C("house-lead-chain", ["house-lead-acid", "house-lead-delay"])]),
      ]),
    texture: R("Swing shaker, plate returns and riser/swell transitions", V("shaker-and-plate",
      "Short shaker drum through high-pass EQ plus a plate return for chords and vocals.",
      [
        D("house-shaker", "stock.drum", { mode: "hat", pitchHz: 5200, pitchDecayMs: 35, bodyDecayMs: 55, noise: 0.72, noiseDecayMs: 70, toneHz: 6800, velPitch: 4, velDecay: 0.35 }),
        D("house-shaker-eq", "stock.eq", { hpHz: 2800, bellHz: 5600, bellGainDb: 1.5, bellQ: 1 }),
        D("house-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 32, decayS: 1.6, dampingDb: 6.5, lowCutHz: 240, width: 1.25, mix: 1 }),
      ],
      [C("house-shaker-chain", ["house-shaker", "house-shaker-eq"]), C("house-fx-chain", ["house-plate"])]),
      [
        V("noise-riser", "DSL resonant noise riser for 4/8-bar builds.",
          [
            P("house-riser", "noise_riser", { rise: 2.2, startHz: 350, endHz: 7000, q: 5.5, air: 0.35, tail: 0.05 }),
            D("house-riser-delay", "stock.delay", { time: "1/8.", feedback: 0.24, pingPong: true, hpHz: 500, lpHz: 6000, mix: 0.2 }),
          ],
          [C("house-fx-chain", ["house-riser", "house-riser-delay"])]),
        V("reverse-swell", "DSL reverse swell into a chorus drop.",
          [
            P("house-swell", "reverse_swell", { swell: 1.4, tone: 1800, air: 0.35, octave: 0.4, cut: 0.05 }),
            D("house-swell-rev", "stock.reverb", { algorithm: "plate", preDelayMs: 50, decayS: 2.2, dampingDb: 7, lowCutHz: 350, width: 1.3, mix: 1 }),
          ],
          [C("house-fx-chain", ["house-swell", "house-swell-rev"])]),
      ]),
    bus: R("Kick-ducked bus glue, soft saturation and limiter", V("house-glue",
      "2:1 bus compressor with sidechain-ready tail and -1 dBTP limiter.",
      [
        D("house-glue", "stock.compressor", { thresholdDbfs: -15, ratio: 2.2, kneeDb: 6, attackMs: 15, releaseMs: 160, makeupDb: 1.5, mix: 0.7 }),
        D("house-limiter", "stock.limiter", { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 120 }),
      ],
      [C("house-master-chain", ["house-glue", "house-limiter"])]),
      [
        V("warm-saturated-bus", "Soft clip and tilt EQ before the limiter for a fuller dance mix.",
          [
            D("house-bus-sat", "stock.saturation", { mode: "soft", driveDb: 2.5, toneHz: 8500, oversample: true, outputDb: -1, mix: 0.7 }),
            D("house-bus-eq", "stock.eq", { hpHz: 28, lpHz: 16500, bellHz: 160, bellGainDb: 1, bellQ: 1.1 }),
            D("house-limiter", "stock.limiter", { inputGainDb: 0.5, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 }),
          ],
          [C("house-master-chain", ["house-bus-eq", "house-bus-sat", "house-limiter"])]),
      ]),
  },
}
