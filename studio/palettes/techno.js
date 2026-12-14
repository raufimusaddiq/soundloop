// Techno palette: hypnotic four-on-the-floor, acid/rolling bass, metallic percussion, dub stabs, long plate/delay and tension risers.
const D = (id, type, params) => ({ id, type, params })
const P = (id, patch, params) => ({ id, type: "dsl", patch, params })
const C = (id, order) => ({ id, order })
const V = (name, description, devices, chains) => ({ name, description, devices, chains })
const R = (summary, def, signatures) => ({ summary, default: def, signatures })

return {
  genre: "techno",
  bpm: [128, 140],
  feel: "Relentless 130–138 BPM 4/4; tight kick, offbeat rumble/acid bass, metallic percussion, dub chord stabs and evolving filter automation.",
  identity: [
    "Tight punchy 52–58 Hz kick with short click and minimal room",
    "Acid/rolling saw-square bassline with high resonance and filter envelope",
    "Metallic hats/percussion, dub-techno chords through long delay and plate",
  ],
  avoid: [
    "Trap 808 slides and sparse half-time",
    "Cheerful house piano stabs and gospel organ chords",
    "Bright clean pop mix; techno is hypnotic, dark, repetitive with subtle evolution",
  ],
  roles: {
    drums: R("Tight 4/4 kick, offbeat open hat/ride, metallic hats and rim", V("driving-techno-kit",
      "Punchy 56 Hz kick, 8 kHz closed hat, 6.5 kHz ride-like open hat, clap/rim through short room.",
      [
        D("techno-kick", "stock.drum", { mode: "kick", pitchHz: 56, pitchDecayMs: 52, bodyDecayMs: 128, noise: 0.2, noiseDecayMs: 20, toneHz: 1700, velPitch: 1.5, velDecay: 0.1 }),
        D("techno-hat", "stock.drum", { mode: "hat", pitchHz: 8800, pitchDecayMs: 16, bodyDecayMs: 20, noise: 0.88, noiseDecayMs: 28, toneHz: 11000, velPitch: 1, velDecay: 0.15 }),
        D("techno-ride", "stock.drum", { mode: "hat", pitchHz: 6800, pitchDecayMs: 42, bodyDecayMs: 34, noise: 0.78, noiseDecayMs: 88, toneHz: 8200, velPitch: 1.5, velDecay: 0.2 }),
        D("techno-rim", "stock.drum", { mode: "snare", pitchHz: 240, pitchDecayMs: 46, bodyDecayMs: 65, noise: 0.6, noiseDecayMs: 62, toneHz: 2200, velPitch: 2, velDecay: 0.2 }),
        D("techno-clap", "stock.drum", { mode: "clap", pitchHz: 215, pitchDecayMs: 58, bodyDecayMs: 80, noise: 0.82, noiseDecayMs: 105, toneHz: 1600, velDecay: 0.2 }),
      ],
      [C("techno-kick-chain", ["techno-kick"]), C("techno-hat-chain", ["techno-hat"]), C("techno-ride-chain", ["techno-ride"]), C("techno-rim-chain", ["techno-rim"]), C("techno-clap-chain", ["techno-clap"])]),
      [
        V("industrial-metal", "DSL metallic hat and metallic-heavy percussion with a roomier snare for dark halls.",
          [
            P("techno-hat-metal", "metallic_hat", { decay: 0.045, cutoff: 7600, metal: 0.88, q: 2.6 }),
            D("techno-hat-hp", "stock.eq", { hpHz: 4500, bellHz: 8600, bellGainDb: 2.5, bellQ: 1.6 }),
            D("techno-kick-hard", "stock.drum", { mode: "kick", pitchHz: 54, pitchDecayMs: 46, bodyDecayMs: 110, noise: 0.24, noiseDecayMs: 16, toneHz: 2100, velDecay: 0.1 }),
            D("techno-hall", "stock.reverb", { algorithm: "room", preDelayMs: 22, decayS: 1.4, dampingDb: 8, lowCutHz: 260, width: 1.2, mix: 0.18 }),
          ],
          [C("techno-kick-chain", ["techno-kick-hard"]), C("techno-hat-chain", ["techno-hat-metal", "techno-hat-hp"]), C("techno-hall-chain", ["techno-hall"])]),
        V("dub-tech-kit", "Softer 50 Hz kick, rim-heavy groove and deep room for dub-techno.",
          [
            D("techno-kick-dub", "stock.drum", { mode: "kick", pitchHz: 50, pitchDecayMs: 68, bodyDecayMs: 165, noise: 0.12, noiseDecayMs: 26, toneHz: 1200, velDecay: 0.2 }),
            D("techno-rim-dub", "stock.drum", { mode: "snare", pitchHz: 225, pitchDecayMs: 55, bodyDecayMs: 78, noise: 0.45, noiseDecayMs: 78, toneHz: 1850, velPitch: 3, velDecay: 0.25 }),
            D("techno-ride-dub", "stock.drum", { mode: "hat", pitchHz: 7200, pitchDecayMs: 50, bodyDecayMs: 42, noise: 0.65, noiseDecayMs: 95, toneHz: 7600, velDecay: 0.25 }),
            D("techno-dub-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 40, decayS: 2.6, dampingDb: 9, lowCutHz: 240, width: 1.35, mix: 0.24 }),
          ],
          [C("techno-kick-chain", ["techno-kick-dub"]), C("techno-rim-chain", ["techno-rim-dub", "techno-dub-plate"]), C("techno-ride-chain", ["techno-ride-dub"])]),
      ]),
    bass: R("Acid/rolling resonant bass, pumping against the kick", V("acid-rolling-bass",
      "Resonant saw bass with quick filter env, glide and drive; classic 303-ish rolling techno low end.",
      [
        D("techno-bass", "stock.synth", { waveform: "saw", cutoffHz: 350, resonance: 0.68, attackS: 0.003, decayS: 0.14, sustain: 0.22, releaseS: 0.09, glideMs: 18, subLevel: 0.28, filterEnvAmount: 1650, filterDecayS: 0.13, filterSustain: 0.14, velCutoff: 700 }),
        D("techno-bass-sat", "stock.saturation", { mode: "soft", driveDb: 4.5, toneHz: 3200, oversample: true, outputDb: -1.5, mix: 0.72 }),
        D("techno-bass-eq", "stock.eq", { hpHz: 34, lpHz: 3400, bellHz: 120, bellGainDb: 1.8, bellQ: 1.3 }),
      ],
      [C("techno-bass-chain", ["techno-bass", "techno-bass-sat", "techno-bass-eq"])]),
      [
        V("rumble-sub", "DSL small-speaker sub with harmonics under a filtered rumble; steady driving low end.",
          [
            P("techno-sub", "sub_harm", { harmonics: 0.58, drive: 1.8, tone: 780, decay: 1.2, punch: 0.3 }),
            D("techno-sub-tape", "stock.tape", { driveDb: 5, wowDepthMs: 0, wowRateHz: 0.5, flutterDepthMs: 0, flutterRateHz: 8, hissLevel: 0.01, toneHz: 2800 }),
          ],
          [C("techno-bass-chain", ["techno-sub", "techno-sub-tape"])]),
        V("square-pulse-bass", "Pulse/square bass with filter envelope and high resonance for chugging tech-house crossover.",
          [
            D("techno-bass-pulse", "stock.synth", { waveform: "pulse", cutoffHz: 420, resonance: 0.5, attackS: 0.004, decayS: 0.18, sustain: 0.3, releaseS: 0.1, pulseWidth: 0.32, glideMs: 12, subLevel: 0.35, filterEnvAmount: 1400, filterDecayS: 0.16, filterSustain: 0.2 }),
            D("techno-bass-chorus", "stock.chorus", { rateHz: 0.28, depthMs: 2.2, voices: 2, mix: 0.16, stereo: false }),
          ],
          [C("techno-bass-chain", ["techno-bass-pulse", "techno-bass-chorus"])]),
      ]),
    keys: R("Dub-techno chord stabs through long delay/plate; minimal metallic keys", V("dub-chord-stab",
      "Short detuned saw/square chord stab through long dotted ping-pong delay and dark plate.",
      [
        D("techno-chord", "stock.synth", { waveform: "saw", cutoffHz: 900, resonance: 0.34, attackS: 0.01, decayS: 0.35, sustain: 0.25, releaseS: 0.4, osc2Wave: "square", osc2DetuneCents: -7, osc2Level: 0.3, unisonVoices: 2, unisonDetuneCents: 7, unisonSpread: 0.4, filterEnvAmount: 1600, filterDecayS: 0.3, filterSustain: 0.18, lfoRate: 0.35, lfoShape: "sine", lfoDest: "cutoff", lfoAmount: 180 }),
        D("techno-chord-delay", "stock.delay", { time: "1/8.", feedback: 0.52, pingPong: true, hpHz: 320, lpHz: 3400, mix: 0.36 }),
        D("techno-chord-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 42, decayS: 3, dampingDb: 9, lowCutHz: 240, width: 1.4, mix: 0.32 }),
      ],
      [C("techno-keys-chain", ["techno-chord", "techno-chord-delay", "techno-chord-plate"])]),
      [
        V("detuned-drone-chord", "Slow supersaw pad chopped by filter automation, very wide and dark.",
          [
            P("techno-pad", "supersaw_pad", { detune: 0.024, cutoff: 1200, attack: 0.35, release: 2.2, drift: 0.007 }),
            D("techno-pad-chorus", "stock.chorus", { rateHz: 0.2, depthMs: 5, voices: 3, mix: 0.35, stereo: true }),
            D("techno-pad-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 50, decayS: 3.6, dampingDb: 10, lowCutHz: 220, width: 1.45, mix: 0.4 }),
          ],
          [C("techno-keys-chain", ["techno-pad", "techno-pad-chorus", "techno-pad-plate"])]),
        V("metallic-organ-stab", "DSL organ stab with bright key click through bitcrush and delay for industrial techno.",
          [
            P("techno-organ", "organ", { sub: 0.35, quint: 0.4, octave: 0.52, tierce: 0.3, upper: 0.25, percussion: 0.65, click: 0.48, bright: 1.35, drive: 0.65, decay: 0.16 }),
            D("techno-organ-bits", "stock.bitcrusher", { bits: 11, downsample: 1.8, mix: 0.22 }),
            D("techno-organ-delay", "stock.delay", { time: "1/8", feedback: 0.44, pingPong: true, hpHz: 400, lpHz: 4200, mix: 0.3 }),
          ],
          [C("techno-keys-chain", ["techno-organ", "techno-organ-bits", "techno-organ-delay"])]),
      ]),
    lead: R("Acid line, metallic pluck or siren motif with long delay", V("acid-lead",
      "Screaming resonant acid line with glide and a dotted delay tail.",
      [
        D("techno-lead-acid", "stock.synth", { waveform: "saw", cutoffHz: 780, resonance: 0.84, attackS: 0.002, decayS: 0.18, sustain: 0.32, releaseS: 0.14, glideMs: 32, subLevel: 0.12, filterEnvAmount: 3100, filterDecayS: 0.22, filterSustain: 0.1, velCutoff: 1100, lfoRate: 0.5, lfoShape: "sine", lfoDest: "cutoff", lfoAmount: 240 }),
        D("techno-lead-sat", "stock.saturation", { mode: "soft", driveDb: 5, toneHz: 5200, oversample: true, outputDb: -1.5, mix: 0.65 }),
        D("techno-lead-delay", "stock.delay", { time: "1/8t", feedback: 0.42, pingPong: true, hpHz: 450, lpHz: 5000, mix: 0.3 }),
      ],
      [C("techno-lead-chain", ["techno-lead-acid", "techno-lead-sat", "techno-lead-delay"])]),
      [
        V("metallic-pluck", "DSL metallic hat pitched as a ringing metallic pluck stabbed through delay.",
          [
            P("techno-lead-metal", "metallic_hat", { decay: 0.16, cutoff: 4200, metal: 0.9, q: 4.2 }),
            D("techno-lead-delay", "stock.delay", { time: "1/8.", feedback: 0.5, pingPong: true, hpHz: 500, lpHz: 5200, mix: 0.34 }),
          ],
          [C("techno-lead-chain", ["techno-lead-metal", "techno-lead-delay"])]),
        V("siren-sweep", "DSL noise riser used as a cycling siren/sweep hook between drops.",
          [
            P("techno-lead-riser", "noise_riser", { rise: 0.9, startHz: 500, endHz: 4500, q: 8.5, air: 0.5, tail: 0.08 }),
            D("techno-lead-delay", "stock.delay", { time: "1/4", feedback: 0.48, pingPong: true, hpHz: 500, lpHz: 5200, mix: 0.32 }),
          ],
          [C("techno-lead-chain", ["techno-lead-riser", "techno-lead-delay"])]),
      ]),
    texture: R("Dub delays, long plates, noise risers and reverse swells", V("dub-space",
      "Long dark plate and feedback delay return; feed keys, claps and stabs.",
      [
        D("techno-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 46, decayS: 3.4, dampingDb: 10, lowCutHz: 220, width: 1.45, mix: 1 }),
        D("techno-delay", "stock.delay", { time: "3/16", feedback: 0.54, pingPong: true, hpHz: 340, lpHz: 3800, mix: 1 }),
      ],
      [C("techno-fx-chain", ["techno-plate", "techno-delay"])]),
      [
        V("riser-build", "DSL long noise riser with deep resonance for 8-bar builds.",
          [
            P("techno-riser", "noise_riser", { rise: 3.2, startHz: 280, endHz: 8200, q: 6.5, air: 0.4, tail: 0.05 }),
            D("techno-riser-sat", "stock.saturation", { mode: "soft", driveDb: 3, toneHz: 8000, outputDb: -1, mix: 0.55 }),
          ],
          [C("techno-fx-chain", ["techno-riser", "techno-riser-sat"])]),
        V("reverse-swell", "DSL reverse swell into the peak-time drop.",
          [
            P("techno-swell", "reverse_swell", { swell: 2, tone: 1700, air: 0.5, octave: 0.45, cut: 0.05 }),
            D("techno-swell-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 80, decayS: 3.6, dampingDb: 9, lowCutHz: 280, width: 1.45, mix: 1 }),
          ],
          [C("techno-fx-chain", ["techno-swell", "techno-swell-plate"])]),
      ]),
    bus: R("Pumping glue, saturation and limiter; tight low end", V("techno-glue",
      "3:1 glue and soft saturation before limiter for dense warehouse sound.",
      [
        D("techno-glue", "stock.compressor", { thresholdDbfs: -16, ratio: 3, kneeDb: 4, attackMs: 12, releaseMs: 100, makeupDb: 1.5, mix: 0.7 }),
        D("techno-bus-sat", "stock.saturation", { mode: "soft", driveDb: 3, toneHz: 8000, oversample: true, outputDb: -1, mix: 0.62 }),
        D("techno-limiter", "stock.limiter", { inputGainDb: 0.5, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 85 }),
      ],
      [C("techno-master-chain", ["techno-glue", "techno-bus-sat", "techno-limiter"])]),
      [
        V("clean-dark-master", "EQ scoop in low-mids, tighter glue and limiter for dub-techno.",
          [
            D("techno-master-eq", "stock.eq", { hpHz: 28, lpHz: 16000, bellHz: 320, bellGainDb: -2, bellQ: 1.2 }),
            D("techno-glue-soft", "stock.compressor", { thresholdDbfs: -18, ratio: 2.2, kneeDb: 6, attackMs: 20, releaseMs: 140, makeupDb: 1, mix: 0.55 }),
            D("techno-limiter", "stock.limiter", { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 110 }),
          ],
          [C("techno-master-chain", ["techno-master-eq", "techno-glue-soft", "techno-limiter"])]),
      ]),
  },
}
