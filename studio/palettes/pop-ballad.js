// Pop ballad palette: soft felt piano/Rhodes, warm strings/pad, gentle sub, restrained drums, emotional lead and lush plate.
const D = (id, type, params) => ({ id, type, params })
const P = (id, patch, params) => ({ id, type: "dsl", patch, params })
const C = (id, order) => ({ id, order })
const V = (name, description, devices, chains) => ({ name, description, devices, chains })
const R = (summary, def, signatures) => ({ summary, default: def, signatures })

return {
  genre: "pop-ballad",
  bpm: [70, 84],
  feel: "Slow 72–80 BPM emotional ballad; real-feeling verse, lifted chorus with strings and drums, wide plate and warm sub.",
  identity: [
    "Soft felt piano / Rhodes arpeggios and warm sustained strings",
    "Gentle sine/triangle bass, soft kick and brushed snare/rim (no hard transients)",
    "Emotional vocal-like or piano-topline hook with long plate and delay",
  ],
  avoid: [
    "EDM four-on-the-floor drop or trap 808 slides",
    "Distorted aggressive bass or harsh bitcrushed drums",
    "Flat dynamics: verse must stay intimate, chorus lifts via strings/drums/octave",
  ],
  roles: {
    drums: R("Soft ballad kit: felt kick, brushed snare/rim, shaker, no aggression", V("soft-ballad-kit",
      "Rounded 58 Hz kick, soft noise snare, gentle closed hat and shaker through small room.",
      [
        D("ballad-kick", "stock.drum", { mode: "kick", pitchHz: 58, pitchDecayMs: 92, bodyDecayMs: 175, noise: 0.1, noiseDecayMs: 30, toneHz: 1250, velPitch: 2, velDecay: 0.2 }),
        D("ballad-snare", "stock.drum", { mode: "snare", pitchHz: 196, pitchDecayMs: 92, bodyDecayMs: 130, noise: 0.6, noiseDecayMs: 135, toneHz: 1500, velPitch: 2, velDecay: 0.3 }),
        D("ballad-hat", "stock.drum", { mode: "hat", pitchHz: 6800, pitchDecayMs: 30, bodyDecayMs: 36, noise: 0.72, noiseDecayMs: 52, toneHz: 7600, velPitch: 1.5, velDecay: 0.2 }),
        D("ballad-room", "stock.reverb", { algorithm: "room", preDelayMs: 26, decayS: 1.4, dampingDb: 8, lowCutHz: 240, width: 1.2, mix: 0.2 }),
      ],
      [C("ballad-kick-chain", ["ballad-kick"]), C("ballad-snare-chain", ["ballad-snare", "ballad-room"]), C("ballad-hat-chain", ["ballad-hat"])]),
      [
        V("brush-and-rim", "Rimshot and brushed hat with soft room for the intimate first verse.",
          [
            D("ballad-rim", "stock.drum", { mode: "snare", pitchHz: 238, pitchDecayMs: 48, bodyDecayMs: 66, noise: 0.34, noiseDecayMs: 80, toneHz: 1920, velPitch: 3, velDecay: 0.3 }),
            D("ballad-brush", "stock.drum", { mode: "hat", pitchHz: 4200, pitchDecayMs: 58, bodyDecayMs: 75, noise: 0.6, noiseDecayMs: 110, toneHz: 5200, velPitch: 2, velDecay: 0.35 }),
            D("ballad-soft-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 42, decayS: 2.4, dampingDb: 9, lowCutHz: 240, width: 1.35, mix: 0.26 }),
          ],
          [C("ballad-snare-chain", ["ballad-rim", "ballad-soft-plate"]), C("ballad-hat-chain", ["ballad-brush"])]),
        V("chorus-kit", "Fuller snare and tom lift with slight room for the final chorus.",
          [
            D("ballad-kick-lift", "stock.drum", { mode: "kick", pitchHz: 55, pitchDecayMs: 82, bodyDecayMs: 155, noise: 0.15, noiseDecayMs: 24, toneHz: 1650, velDecay: 0.15 }),
            D("ballad-snare-lift", "stock.drum", { mode: "snare", pitchHz: 188, pitchDecayMs: 102, bodyDecayMs: 140, noise: 0.74, noiseDecayMs: 160, toneHz: 1800, velDecay: 0.25 }),
            D("ballad-tom", "stock.drum", { mode: "tom", pitchHz: 150, pitchDecayMs: 105, bodyDecayMs: 170, noise: 0.12, noiseDecayMs: 50, toneHz: 1150, velPitch: 6, velDecay: 0.35 }),
            D("ballad-chorus-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 36, decayS: 2.8, dampingDb: 7, lowCutHz: 260, width: 1.4, mix: 0.34 }),
          ],
          [C("ballad-kick-chain", ["ballad-kick-lift"]), C("ballad-snare-chain", ["ballad-snare-lift", "ballad-chorus-plate"]), C("ballad-tom-chain", ["ballad-tom"])]),
      ]),
    bass: R("Gentle warm sub/triangle bass with soft attack, no growl", V("warm-round-ballad-bass",
      "Triangle/sine bass with soft attack, smooth sustain and gentle saturation; supports without dominating.",
      [
        D("ballad-bass", "stock.synth", { waveform: "triangle", cutoffHz: 380, resonance: 0.1, attackS: 0.03, decayS: 0.45, sustain: 0.65, releaseS: 0.45, subLevel: 0.45, osc2Wave: "sine", osc2DetuneCents: 4, osc2Level: 0.22, velCutoff: 250 }),
        D("ballad-bass-sat", "stock.saturation", { mode: "soft", driveDb: 1.5, toneHz: 1600, outputDb: -0.5, mix: 0.4 }),
        D("ballad-bass-lp", "stock.eq", { hpHz: 34, lpHz: 2000, bellHz: 100, bellGainDb: 1, bellQ: 1.1 }),
      ],
      [C("ballad-bass-chain", ["ballad-bass", "ballad-bass-sat", "ballad-bass-lp"])]),
      [
        V("harmonic-sub-ballad", "DSL small-speaker sub with warm harmonics and gentle attack for intimate verses.",
          [
            P("ballad-bass-subharm", "sub_harm", { harmonics: 0.32, drive: 0.7, tone: 600, decay: 1.5, punch: 0.1 }),
            D("ballad-bass-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 80, decayS: 3, dampingDb: 10, lowCutHz: 120, width: 1.2, mix: 0.18 }),
          ],
          [C("ballad-bass-chain", ["ballad-bass-subharm", "ballad-bass-plate"])]),
        V("piano-bass", "Warm low FM/Rhodes bass with soft tremolo for piano-driven ballads.",
          [
            P("ballad-bass-fm", "rhodes_tine", { index: 1.1, decay: 1.6, bell: 0.12, bark: 0.1, tremRate: 3, tremDepth: 0.14, bright: 0.4 }),
            D("ballad-bass-lp", "stock.eq", { hpHz: 36, lpHz: 1200, bellHz: 150, bellGainDb: 1.5, bellQ: 1.1 }),
          ],
          [C("ballad-bass-chain", ["ballad-bass-fm", "ballad-bass-lp"])]),
      ]),
    keys: R("Felt Rhodes/piano arpeggios and warm string pad", V("felt-rhodes-and-strings",
      "DSL Rhodes keys with tremolo through chorus and plate; layer with a slow triangle/saw string pad.",
      [
        P("ballad-rhodes", "rhodes_tine", { index: 1.9, decay: 2.6, bell: 0.4, bark: 0.24, tremRate: 3.8, tremDepth: 0.24, bright: 0.8 }),
        D("ballad-keys-chorus", "stock.chorus", { rateHz: 0.28, depthMs: 3.6, voices: 2, mix: 0.28, stereo: true }),
        D("ballad-keys-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 48, decayS: 3.2, dampingDb: 8, lowCutHz: 240, width: 1.4, mix: 0.36 }),
        D("ballad-strings-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 64, decayS: 3.8, dampingDb: 9, lowCutHz: 220, width: 1.45, mix: 0.4 }),
        D("ballad-strings", "stock.synth", { waveform: "saw", cutoffHz: 1150, resonance: 0.14, attackS: 0.55, decayS: 0.8, sustain: 0.82, releaseS: 1.8, osc2Wave: "saw", osc2DetuneCents: -7, osc2Level: 0.35, unisonVoices: 4, unisonDetuneCents: 8, unisonSpread: 0.55, filterEnvAmount: 500, filterAttackS: 0.4, filterDecayS: 0.8, filterSustain: 0.5 }),
      ],
      [C("ballad-keys-chain", ["ballad-rhodes", "ballad-keys-chorus", "ballad-keys-plate"]), C("ballad-strings-chain", ["ballad-strings", "ballad-strings-plate"])]),
      [
        V("soft-piano-arps", "Stock triangle/sine pluck with a long plate for felt-piano-like arpeggios.",
          [
            D("ballad-piano", "stock.synth", { waveform: "triangle", cutoffHz: 1900, resonance: 0.12, attackS: 0.006, decayS: 0.75, sustain: 0.24, releaseS: 0.6, osc2Wave: "sine", osc2DetuneCents: 7, osc2Level: 0.22, filterEnvAmount: 1300, filterDecayS: 0.6, filterSustain: 0.1, velCutoff: 600 }),
            D("ballad-piano-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 50, decayS: 3.4, dampingDb: 8, lowCutHz: 220, width: 1.4, mix: 0.34 }),
          ],
          [C("ballad-keys-chain", ["ballad-piano", "ballad-piano-plate"])]),
        V("shimmer-string-pad", "DSL shimmer pad + supersaw through slow chorus and huge plate for lift sections.",
          [
            P("ballad-shimmer", "shimmer_pad", { shimmer: 0.4, cloud: 0.3, sizeMs: 180, feedback: 0.45, cutoff: 1900, attack: 1.2, release: 3.6 }),
            P("ballad-supersaw", "supersaw_pad", { detune: 0.014, cutoff: 1500, attack: 0.8, release: 3, drift: 0.004 }),
            D("ballad-pad-chorus", "stock.chorus", { rateHz: 0.22, depthMs: 6, voices: 3, mix: 0.36, stereo: true }),
            D("ballad-pad-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 70, decayS: 4.2, dampingDb: 9, lowCutHz: 220, width: 1.5, mix: 0.44 }),
          ],
          [C("ballad-pad-chain", ["ballad-supersaw", "ballad-pad-chorus", "ballad-pad-plate"]), C("ballad-shimmer-chain", ["ballad-shimmer"])]),
      ]),
    lead: R("Emotional vocal-ish, bell or piano topline motif", V("vocal-ballad-topline",
      "DSL breathy formant voice with vibrato, chorus and plate; wordless topline hook.",
      [
        P("ballad-lead-vox", "formant_vox", { morph: 0.42, morphRate: 0.55, morphDepth: 0.18, breath: 0.3, formantQ: 5.4, vibrato: 0.01, attack: 0.09, release: 0.45 }),
        D("ballad-lead-chorus", "stock.chorus", { rateHz: 0.32, depthMs: 4, voices: 2, mix: 0.3, stereo: true }),
        D("ballad-lead-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 55, decayS: 3.4, dampingDb: 8, lowCutHz: 260, width: 1.4, mix: 0.4 }),
        D("ballad-lead-delay", "stock.delay", { time: "1/4", feedback: 0.3, pingPong: true, hpHz: 380, lpHz: 4200, mix: 0.24 }),
      ],
      [C("ballad-lead-chain", ["ballad-lead-vox", "ballad-lead-chorus", "ballad-lead-plate", "ballad-lead-delay"])]),
      [
        V("glass-bell-topline", "DSL plucked bell with warm decay and long plate for a fragile pop hook.",
          [
            P("ballad-lead-bell", "plucked_bell", { decay: 1.9, bright: 0.85, inharm: 0.1, strike: 0.3 }),
            D("ballad-lead-chorus", "stock.chorus", { rateHz: 0.26, depthMs: 3.6, voices: 2, mix: 0.28, stereo: true }),
            D("ballad-lead-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 60, decayS: 3.6, dampingDb: 8, lowCutHz: 280, width: 1.4, mix: 0.42 }),
          ],
          [C("ballad-lead-chain", ["ballad-lead-bell", "ballad-lead-chorus", "ballad-lead-plate"])]),
        V("sax-like-synth", "Sine/square lead with breath and slow vibrato through plate for 80s ballad sax feel.",
          [
            D("ballad-lead-sax", "stock.synth", { waveform: "square", cutoffHz: 1650, resonance: 0.22, attackS: 0.06, decayS: 0.3, sustain: 0.75, releaseS: 0.4, osc2Wave: "sine", osc2DetuneCents: 6, osc2Level: 0.28, noiseLevel: 0.05, glideMs: 46, filterEnvAmount: 900, filterAttackS: 0.05, filterDecayS: 0.3, filterSustain: 0.45, lfoRate: 5.1, lfoShape: "sine", lfoDest: "pitch", lfoAmount: 26 }),
            D("ballad-lead-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 55, decayS: 3.2, dampingDb: 8, lowCutHz: 280, width: 1.35, mix: 0.38 }),
          ],
          [C("ballad-lead-chain", ["ballad-lead-sax", "ballad-lead-plate"])]),
      ]),
    texture: R("Lush plate, dotted delays and gentle reverse swells/risers", V("lush-plate",
      "Large plate and quarter-note ping-pong delay for keys, lead and snare.",
      [
        D("ballad-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 56, decayS: 4, dampingDb: 8, lowCutHz: 240, width: 1.45, mix: 1 }),
        D("ballad-delay", "stock.delay", { time: "1/4", feedback: 0.36, pingPong: true, hpHz: 360, lpHz: 4200, mix: 1 }),
      ],
      [C("ballad-fx-chain", ["ballad-plate", "ballad-delay"])]),
      [
        V("reverse-swell", "DSL reverse swell into the final chorus with long plate.",
          [
            P("ballad-swell", "reverse_swell", { swell: 2.2, tone: 1400, air: 0.4, octave: 0.4, cut: 0.07 }),
            D("ballad-swell-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 90, decayS: 4.5, dampingDb: 9, lowCutHz: 240, width: 1.5, mix: 1 }),
          ],
          [C("ballad-fx-chain", ["ballad-swell", "ballad-swell-plate"])]),
        V("gentle-riser", "DSL soft noise riser for pre-chorus lifts; slow and unaggressive.",
          [
            P("ballad-riser", "noise_riser", { rise: 3, startHz: 200, endHz: 3200, q: 2.8, air: 0.5, tail: 0.12 }),
            D("ballad-riser-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 70, decayS: 3.4, dampingDb: 9, lowCutHz: 260, width: 1.4, mix: 0.55 }),
          ],
          [C("ballad-fx-chain", ["ballad-riser", "ballad-riser-plate"])]),
      ]),
    bus: R("Gentle glue, warm saturation and limiter preserving dynamics", V("ballad-glue",
      "1.8:1 glue with slow release and -1.5 dBTP limiter; keep verse/chorus dynamics.",
      [
        D("ballad-glue", "stock.compressor", { thresholdDbfs: -20, ratio: 1.8, kneeDb: 8, attackMs: 30, releaseMs: 220, makeupDb: 1, mix: 0.55 }),
        D("ballad-limiter", "stock.limiter", { inputGainDb: 0, ceilingDbtp: -1.5, lookaheadMs: 5, releaseMs: 150 }),
      ],
      [C("ballad-master-chain", ["ballad-glue", "ballad-limiter"])]),
      [
        V("warm-master", "Warm tape/soft-saturation master with subtle top roll-off.",
          [
            D("ballad-master-eq", "stock.eq", { hpHz: 30, lpHz: 15500, bellHz: 300, bellGainDb: -1, bellQ: 1 }),
            D("ballad-master-sat", "stock.saturation", { mode: "soft", driveDb: 1.5, toneHz: 6500, outputDb: -0.5, mix: 0.5 }),
            D("ballad-limiter", "stock.limiter", { inputGainDb: 0.5, ceilingDbtp: -1.5, lookaheadMs: 5, releaseMs: 170 }),
          ],
          [C("ballad-master-chain", ["ballad-master-eq", "ballad-master-sat", "ballad-limiter"])]),
      ]),
  },
}
