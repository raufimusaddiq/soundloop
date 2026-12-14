// Drill palette: sliding 808s, dark ominous strings/bells, choppy hats, sparse snare/clap, distorted low-mid grit.
const D = (id, type, params) => ({ id, type, params })
const P = (id, patch, params) => ({ id, type: "dsl", patch, params })
const C = (id, order) => ({ id, order })
const V = (name, description, devices, chains) => ({ name, description, devices, chains })
const R = (summary, def, signatures) => ({ summary, default: def, signatures })

return {
  genre: "drill",
  bpm: [138, 146],
  feel: "Half-time 140 BPM with sliding 808s, sparse skittering hats, cold minor strings and dark bell motifs.",
  identity: [
    "Gliding/sliding 808 bass with pitch drop and saturation (legato slides)",
    "Dark minor string/organ pads, eerie bells, UK drill choir-ish stab",
    "Sparse kick/snare/clap, choppy hat patterns with rare rolls",
  ],
  avoid: [
    "Bright major-key pop chords or bouncy house stabs",
    "Constant four-on-the-floor or dense trap triplet hats",
    "Clean sub without grit; drill low end needs edge and slides",
  ],
  roles: {
    drums: R("Sparse drill kit: punchy kick, tight clap/snare, skittering hats", V("drill-sparse-kit",
      "Tight 55 Hz kick, crisp snare/clap with noise, short 8 kHz hat for choppy 16th figures.",
      [
        D("drill-kick", "stock.drum", { mode: "kick", pitchHz: 55, pitchDecayMs: 48, bodyDecayMs: 150, noise: 0.1, noiseDecayMs: 18, toneHz: 1450, velPitch: 3, velDecay: 0.2 }),
        D("drill-snare", "stock.drum", { mode: "snare", pitchHz: 200, pitchDecayMs: 75, bodyDecayMs: 100, noise: 0.84, noiseDecayMs: 112, toneHz: 2050, velPitch: 3, velDecay: 0.25 }),
        D("drill-clap", "stock.drum", { mode: "clap", pitchHz: 235, pitchDecayMs: 55, bodyDecayMs: 78, noise: 0.8, noiseDecayMs: 95, toneHz: 1800, velDecay: 0.25 }),
        D("drill-hat", "stock.drum", { mode: "hat", pitchHz: 8200, pitchDecayMs: 18, bodyDecayMs: 22, noise: 0.94, noiseDecayMs: 26, toneHz: 9800, velPitch: 2, velDecay: 0.15 }),
        D("drill-hat-eq", "stock.eq", { hpHz: 6000, bellHz: 9800, bellGainDb: 2, bellQ: 1.5 }),
      ],
      [C("drill-kick-chain", ["drill-kick"]), C("drill-snare-chain", ["drill-snare"]), C("drill-clap-chain", ["drill-clap"]), C("drill-hat-chain", ["drill-hat", "drill-hat-eq"])]),
      [
        V("metallic-skit-hats", "DSL metallic hat with tight decay for fast 1/32 stutters; rimshot tom fill.",
          [
            P("drill-hat-metal", "metallic_hat", { decay: 0.022, cutoff: 9800, metal: 0.78, q: 2.8 }),
            D("drill-hat-hp", "stock.eq", { hpHz: 6800, bellHz: 10400, bellGainDb: 2.2, bellQ: 1.8 }),
            D("drill-rim", "stock.drum", { mode: "snare", pitchHz: 252, pitchDecayMs: 44, bodyDecayMs: 62, noise: 0.42, noiseDecayMs: 68, toneHz: 1950, velPitch: 4, velDecay: 0.25 }),
            D("drill-kick-tighter", "stock.drum", { mode: "kick", pitchHz: 58, pitchDecayMs: 42, bodyDecayMs: 128, noise: 0.14, noiseDecayMs: 15, toneHz: 1750, velDecay: 0.15 }),
          ],
          [C("drill-kick-chain", ["drill-kick-tighter"]), C("drill-rim-chain", ["drill-rim"]), C("drill-hat-chain", ["drill-hat-metal", "drill-hat-hp"])]),
        V("heavy-room-kit", "Roomier snare with more body and dark room for the darker second drop.",
          [
            D("drill-kick-heavy", "stock.drum", { mode: "kick", pitchHz: 52, pitchDecayMs: 58, bodyDecayMs: 185, noise: 0.12, noiseDecayMs: 24, toneHz: 1200, velPitch: 2, velDecay: 0.3 }),
            D("drill-snare-fat", "stock.drum", { mode: "snare", pitchHz: 182, pitchDecayMs: 95, bodyDecayMs: 135, noise: 0.8, noiseDecayMs: 150, toneHz: 1700, velPitch: 2, velDecay: 0.35 }),
            D("drill-room", "stock.reverb", { algorithm: "room", preDelayMs: 16, decayS: 0.85, dampingDb: 8, lowCutHz: 280, width: 1.05, mix: 0.18 }),
          ],
          [C("drill-kick-chain", ["drill-kick-heavy"]), C("drill-snare-chain", ["drill-snare-fat", "drill-room"])]),
      ]),
    bass: R("Gliding 808 with hard pitch drop, drive and mid grit", V("sliding-808",
      "DSL 808 with long pitch drop and hard saturation; pair with stock.synth glide for legato slides.",
      [
        P("drill-808", "808", { pitchDecay: 0.09, pitchDrop: 2.6, decay: 0.44, drive: 3.2 }),
        D("drill-808-sat", "stock.saturation", { mode: "soft", driveDb: 5, toneHz: 3000, outputDb: -1.5, mix: 0.72 }),
        D("drill-808-eq", "stock.eq", { hpHz: 30, lpHz: 3800, bellHz: 170, bellGainDb: 2, bellQ: 1.4 }),
      ],
      [C("drill-bass-chain", ["drill-808", "drill-808-sat", "drill-808-eq"])]),
      [
        V("slide-sub-harm", "DSL small-speaker sub with harmonics and drive for clean phone translation of slides.",
          [
            P("drill-sub", "sub_harm", { harmonics: 0.66, drive: 2.1, tone: 1050, decay: 0.62, punch: 0.45 }),
            D("drill-sub-sat", "stock.saturation", { mode: "soft", driveDb: 4, toneHz: 2600, outputDb: -1, mix: 0.65 }),
          ],
          [C("drill-bass-chain", ["drill-sub", "drill-sub-sat"])]),
        V("growling-fold-bass", "Wavefolded mid-bass for aggressive drill/hardwave sections.",
          [
            P("drill-fold", "wavefold_bass", { drive: 1.8, cutoff: 620, fold: 1.25, decay: 0.8 }),
            D("drill-fold-tape", "stock.tape", { driveDb: 6, wowDepthMs: 0, wowRateHz: 0.5, flutterDepthMs: 0, flutterRateHz: 8, hissLevel: 0, toneHz: 3200 }),
          ],
          [C("drill-bass-chain", ["drill-fold", "drill-fold-tape"])]),
        V("stock-slide-sub", "Stock-only gliding triangle/sine sub for slides with saturation.",
          [
            D("drill-bass-synth", "stock.synth", { waveform: "sine", cutoffHz: 280, resonance: 0.18, attackS: 0.003, decayS: 0.42, sustain: 0.55, releaseS: 0.25, glideMs: 85, subLevel: 0.62, osc2Wave: "triangle", osc2DetuneCents: 7, osc2Level: 0.2, filterEnvAmount: 650, filterDecayS: 0.2, filterSustain: 0.2 }),
            D("drill-bass-synth-sat", "stock.saturation", { mode: "soft", driveDb: 4.5, toneHz: 2800, outputDb: -1.2, mix: 0.75 }),
          ],
          [C("drill-bass-chain", ["drill-bass-synth", "drill-bass-synth-sat"])]),
      ]),
    keys: R("Cold minor strings, dark organ and eerie bells", V("cold-minor-strings",
      "Wide detuned saw pad with slow attack, chorus and dark plate; ominous minor chords.",
      [
        D("drill-strings", "stock.synth", { waveform: "saw", cutoffHz: 1050, resonance: 0.22, attackS: 0.16, decayS: 0.5, sustain: 0.82, releaseS: 1.2, osc2Wave: "saw", osc2DetuneCents: -8, osc2Level: 0.4, unisonVoices: 4, unisonDetuneCents: 10, unisonSpread: 0.6, filterEnvAmount: 700, filterDecayS: 0.6, filterSustain: 0.4, lfoRate: 0.25, lfoShape: "sine", lfoDest: "cutoff", lfoAmount: 130 }),
        D("drill-strings-chorus", "stock.chorus", { rateHz: 0.3, depthMs: 5.5, voices: 3, mix: 0.34, stereo: true }),
        D("drill-strings-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 40, decayS: 2.6, dampingDb: 9, lowCutHz: 240, width: 1.4, mix: 0.34 }),
      ],
      [C("drill-keys-chain", ["drill-strings", "drill-strings-chorus", "drill-strings-plate"])]),
      [
        V("dark-organ-drone", "DSL organ with dark bright setting and slow chorus; sustained minor chords.",
          [
            P("drill-organ", "organ", { sub: 0.55, quint: 0.38, octave: 0.42, tierce: 0.24, upper: 0.15, percussion: 0.35, click: 0.22, bright: 0.85, drive: 0.55, decay: 0.65 }),
            D("drill-organ-chorus", "stock.chorus", { rateHz: 0.28, depthMs: 4.6, voices: 2, mix: 0.3, stereo: true }),
            D("drill-organ-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 35, decayS: 2.4, dampingDb: 9, lowCutHz: 220, width: 1.3, mix: 0.28 }),
          ],
          [C("drill-keys-chain", ["drill-organ", "drill-organ-chorus", "drill-organ-plate"])]),
        V("bell-motif-keys", "DSL plucked bell with dark inharmonic shimmer through delay for eerie night cues.",
          [
            P("drill-bell", "plucked_bell", { decay: 1.4, bright: 0.7, inharm: 0.22, strike: 0.3 }),
            D("drill-bell-delay", "stock.delay", { time: "1/8t", feedback: 0.3, pingPong: true, hpHz: 400, lpHz: 3800, mix: 0.24 }),
          ],
          [C("drill-keys-chain", ["drill-bell", "drill-bell-delay"])]),
      ]),
    lead: R("Eerie bell, choir-ish or flute motif with heavy echo", V("eerie-bell-motif",
      "DSL plucked bell hook with minor intervals through dotted delay and dark plate.",
      [
        P("drill-lead-bell", "plucked_bell", { decay: 0.75, bright: 1.05, inharm: 0.16, strike: 0.55 }),
        D("drill-lead-delay", "stock.delay", { time: "1/8.", feedback: 0.34, pingPong: true, hpHz: 480, lpHz: 4400, mix: 0.28 }),
        D("drill-lead-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 38, decayS: 2, dampingDb: 8, lowCutHz: 300, width: 1.3, mix: 0.24 }),
      ],
      [C("drill-lead-chain", ["drill-lead-bell", "drill-lead-delay", "drill-lead-plate"])]),
      [
        V("dark-choir-stab", "DSL formant choir-ish stab with low morph through plate; cold hook.",
          [
            P("drill-lead-vox", "formant_vox", { morph: 0.72, morphRate: 0.8, morphDepth: 0.22, breath: 0.28, formantQ: 6.2, vibrato: 0.005, attack: 0.05, release: 0.3 }),
            D("drill-lead-chorus", "stock.chorus", { rateHz: 0.4, depthMs: 4.2, voices: 3, mix: 0.34, stereo: true }),
            D("drill-lead-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 45, decayS: 2.2, dampingDb: 9, lowCutHz: 260, width: 1.35, mix: 0.32 }),
          ],
          [C("drill-lead-chain", ["drill-lead-vox", "drill-lead-chorus", "drill-lead-plate"])]),
        V("whistle-drill", "Sine/triangle whistle with delay and glide, sparse two-note calls.",
          [
            D("drill-lead-whistle", "stock.synth", { waveform: "triangle", cutoffHz: 4200, resonance: 0.1, attackS: 0.04, decayS: 0.3, sustain: 0.7, releaseS: 0.35, glideMs: 70, osc2Wave: "sine", osc2DetuneCents: 5, osc2Level: 0.25, lfoRate: 5, lfoShape: "sine", lfoDest: "pitch", lfoAmount: 30, noiseLevel: 0.05 }),
            D("drill-lead-delay", "stock.delay", { time: "1/8", feedback: 0.36, pingPong: true, hpHz: 500, lpHz: 4200, mix: 0.3 }),
          ],
          [C("drill-lead-chain", ["drill-lead-whistle", "drill-lead-delay"])]),
      ]),
    texture: R("Dark room, vinyl/tape grit, risers and reverse swells", V("dark-room-and-tape",
      "Dark plate plus subtle tape saturation for cold atmosphere.",
      [
        D("drill-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 34, decayS: 2.4, dampingDb: 10, lowCutHz: 220, width: 1.3, mix: 1 }),
        D("drill-tape", "stock.tape", { driveDb: 4, wowDepthMs: 0.3, wowRateHz: 0.35, flutterDepthMs: 0.05, flutterRateHz: 7, hissLevel: 0.03, toneHz: 7200 }),
      ],
      [C("drill-fx-chain", ["drill-tape", "drill-plate"])]),
      [
        V("riser-before-drop", "DSL riser with dark resonance for 4-bar builds.",
          [
            P("drill-riser", "noise_riser", { rise: 1.4, startHz: 220, endHz: 5200, q: 5.5, air: 0.3, tail: 0.03 }),
            D("drill-riser-delay", "stock.delay", { time: "1/8t", feedback: 0.28, pingPong: true, hpHz: 400, lpHz: 5200, mix: 0.22 }),
          ],
          [C("drill-fx-chain", ["drill-riser", "drill-riser-delay"])]),
        V("reverse-swell", "DSL reverse swell with dark plate for drops and breakdowns.",
          [
            P("drill-swell", "reverse_swell", { swell: 1.1, tone: 1400, air: 0.45, octave: 0.45, cut: 0.04 }),
            D("drill-swell-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 70, decayS: 2.8, dampingDb: 10, lowCutHz: 280, width: 1.3, mix: 1 }),
          ],
          [C("drill-fx-chain", ["drill-swell", "drill-swell-plate"])]),
      ]),
    bus: R("Saturated dark glue and limiter", V("dark-glue",
      "Hard-leaning soft saturation and 3:1 glue before limiter for dark pressure.",
      [
        D("drill-glue", "stock.compressor", { thresholdDbfs: -17, ratio: 3, kneeDb: 4, attackMs: 14, releaseMs: 120, makeupDb: 1.5, mix: 0.7 }),
        D("drill-bus-sat", "stock.saturation", { mode: "soft", driveDb: 3.5, toneHz: 6000, oversample: true, outputDb: -1, mix: 0.7 }),
        D("drill-limiter", "stock.limiter", { inputGainDb: 0.5, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 95 }),
      ],
      [C("drill-master-chain", ["drill-glue", "drill-bus-sat", "drill-limiter"])]),
      [
        V("dark-tilt-master", "Low-mid emphasis and tape grit before limiter.",
          [
            D("drill-master-eq", "stock.eq", { hpHz: 28, lpHz: 14500, bellHz: 220, bellGainDb: 1.5, bellQ: 1.1 }),
            D("drill-master-tape", "stock.tape", { driveDb: 4.5, wowDepthMs: 0.15, wowRateHz: 0.4, flutterDepthMs: 0.02, flutterRateHz: 6, hissLevel: 0.02, toneHz: 7200 }),
            D("drill-limiter", "stock.limiter", { inputGainDb: 0.5, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 }),
          ],
          [C("drill-master-chain", ["drill-master-eq", "drill-master-tape", "drill-limiter"])]),
      ]),
  },
}
