// DnB palette: sharp two-step breaks, moving comb reese + sine sub, metallic hats, aggressive mid-bass.
const D = (id, type, params) => ({ id, type, params })
const P = (id, patch, params) => ({ id, type: "dsl", patch, params })
const C = (id, order) => ({ id, order })
const V = (name, description, devices, chains) => ({ name, description, devices, chains })
const R = (summary, def, signatures) => ({ summary, default: def, signatures })

return {
  genre: "dnb",
  bpm: [172, 176],
  feel: "Fast 172–176 BPM two-step breaks; tight kick/snare, growling moving reese bass, crisp metallic hats.",
  identity: [
    "Tight 55–65 Hz punch kick with sharp 170–220 Hz snare and ghost snares",
    "Moving comb/filter reese bass through saturation, layered sine sub",
    "Fast metallic hats and 16th/32nd rolls; half-time breakdown contrast",
  ],
  avoid: [
    "Lo-fi tape wobble or dusty low-passed drums",
    "Slow 4/4 house kick pattern or sparse trap half-time throughout",
    "Static 808-style bass with long pitch drop",
  ],
  roles: {
    drums: R("Sharp tight breakbeat kit; fast kick, snappy snare, metallic hats", V("two-step-break",
      "Tight 60 Hz kick, crisp noise snare, metallic 7.6 kHz hat through high-pass EQ.",
      [
        D("dnb-kick", "stock.drum", { mode: "kick", pitchHz: 60, pitchDecayMs: 52, bodyDecayMs: 115, noise: 0.12, noiseDecayMs: 24, toneHz: 1600, velPitch: 2, velDecay: 0.15 }),
        D("dnb-snare", "stock.drum", { mode: "snare", pitchHz: 196, pitchDecayMs: 92, bodyDecayMs: 110, noise: 0.84, noiseDecayMs: 145, toneHz: 2300, velPitch: 3, velDecay: 0.25 }),
        D("dnb-hat", "stock.drum", { mode: "hat", pitchHz: 7600, pitchDecayMs: 20, bodyDecayMs: 22, noise: 0.95, noiseDecayMs: 34, toneHz: 9800, velPitch: 1.5, velDecay: 0.15 }),
        D("dnb-drum-eq", "stock.eq", { hpHz: 34, lpHz: 15500, bellHz: 300, bellGainDb: -1.2, bellQ: 1 }),
      ],
      [C("dnb-kick-chain", ["dnb-kick"]), C("dnb-snare-chain", ["dnb-snare"]), C("dnb-hat-chain", ["dnb-hat", "dnb-drum-eq"])]),
      [
        V("metallic-break", "DSL metallic hat for 1/32 rolls and a DSL clap/ghost layer under the snare.",
          [
            P("dnb-hat-metal", "metallic_hat", { decay: 0.03, cutoff: 8800, metal: 0.82, q: 1.9 }),
            D("dnb-hat-hp", "stock.eq", { hpHz: 5800, bellHz: 9800, bellGainDb: 2, bellQ: 1.6 }),
            P("dnb-clap", "clap", { cutoff: 1700, decay: 0.11, spread: 0.008, q: 2.4 }),
            D("dnb-kick-snappy", "stock.drum", { mode: "kick", pitchHz: 57, pitchDecayMs: 46, bodyDecayMs: 98, noise: 0.16, noiseDecayMs: 18, toneHz: 1900, velDecay: 0.1 }),
            D("dnb-snare-crack", "stock.drum", { mode: "snare", pitchHz: 208, pitchDecayMs: 82, bodyDecayMs: 100, noise: 0.9, noiseDecayMs: 125, toneHz: 2700, velDecay: 0.3 }),
          ],
          [C("dnb-kick-chain", ["dnb-kick-snappy"]), C("dnb-snare-chain", ["dnb-snare-crack"]), C("dnb-clap-chain", ["dnb-clap"]), C("dnb-hat-chain", ["dnb-hat-metal", "dnb-hat-hp"])]),
        V("jungle-amen", "Roomier snare and rolling tom for chopped-break fills, slightly lower kick.",
          [
            D("dnb-kick-jungle", "stock.drum", { mode: "kick", pitchHz: 54, pitchDecayMs: 62, bodyDecayMs: 130, noise: 0.1, noiseDecayMs: 28, toneHz: 1300, velDecay: 0.2 }),
            D("dnb-snare-jungle", "stock.drum", { mode: "snare", pitchHz: 184, pitchDecayMs: 108, bodyDecayMs: 130, noise: 0.78, noiseDecayMs: 165, toneHz: 1900, velPitch: 4, velDecay: 0.3 }),
            D("dnb-tom-break", "stock.drum", { mode: "tom", pitchHz: 140, pitchDecayMs: 90, bodyDecayMs: 150, noise: 0.25, noiseDecayMs: 55, toneHz: 1100, velPitch: 6, velDecay: 0.45 }),
            D("dnb-room", "stock.reverb", { algorithm: "room", preDelayMs: 14, decayS: 1, dampingDb: 7, lowCutHz: 260, width: 1.1, mix: 0.16 }),
          ],
          [C("dnb-kick-chain", ["dnb-kick-jungle"]), C("dnb-snare-chain", ["dnb-snare-jungle", "dnb-room"]), C("dnb-tom-chain", ["dnb-tom-break"])]),
      ]),
    bass: R("Moving reese with sine sub layer, saturated and aggressive", V("moving-reese",
      "DSL detuned-saw/comb reese into soft saturation, filtered for growl.",
      [
        P("dnb-reese", "reese", { detune: 0.018, cutoff: 420, drive: 1.7, comb: 22 }),
        D("dnb-reese-sat", "stock.saturation", { mode: "soft", driveDb: 5, toneHz: 4200, oversample: true, outputDb: -1.5, mix: 0.75 }),
        D("dnb-reese-eq", "stock.eq", { hpHz: 32, lpHz: 7500, bellHz: 240, bellGainDb: 2, bellQ: 1.3 }),
      ],
      [C("dnb-bass-chain", ["dnb-reese", "dnb-reese-sat", "dnb-reese-eq"])]),
      [
        V("sub-layered-reese", "DSL small-speaker sub under a reese-style synth layer; switchable for clean subs.",
          [
            P("dnb-sub", "sub_harm", { harmonics: 0.42, drive: 1.9, tone: 1200, decay: 1.4, punch: 0.35 }),
            D("dnb-sub-sat", "stock.saturation", { mode: "soft", driveDb: 3, toneHz: 2800, outputDb: -1, mix: 0.6 }),
          ],
          [C("dnb-bass-chain", ["dnb-sub", "dnb-sub-sat"])]),
        V("neuro-fold-bass", "Wavefolded mid-bass through drive for neurofunk fills and second drops.",
          [
            P("dnb-fold", "wavefold_bass", { drive: 2.2, cutoff: 950, fold: 1.5, decay: 1.1 }),
            D("dnb-fold-chorus", "stock.chorus", { rateHz: 0.6, depthMs: 3.5, voices: 2, mix: 0.22, stereo: true }),
            D("dnb-fold-sat", "stock.saturation", { mode: "hard", driveDb: 4, toneHz: 5200, oversample: true, outputDb: -2, mix: 0.6 }),
          ],
          [C("dnb-bass-chain", ["dnb-fold", "dnb-fold-chorus", "dnb-fold-sat"])]),
        V("stock-reese", "Stock-only detuned saw/square reese through saturation and mid EQ.",
          [
            D("dnb-bass-synth", "stock.synth", { waveform: "saw", cutoffHz: 380, resonance: 0.45, attackS: 0.005, decayS: 0.3, sustain: 0.8, releaseS: 0.18, glideMs: 30, osc2Wave: "saw", osc2DetuneCents: 14, osc2Level: 0.48, unisonVoices: 2, unisonDetuneCents: 12, unisonSpread: 0.4, subLevel: 0.48, filterEnvAmount: 650, filterDecayS: 0.3, filterSustain: 0.4 }),
            D("dnb-bass-synth-sat", "stock.saturation", { mode: "soft", driveDb: 6, toneHz: 4000, oversample: true, outputDb: -1.5, mix: 0.75 }),
            D("dnb-bass-synth-eq", "stock.eq", { hpHz: 32, lpHz: 7500, bellHz: 240, bellGainDb: 2, bellQ: 1.3 }),
          ],
          [C("dnb-bass-chain", ["dnb-bass-synth", "dnb-bass-synth-sat", "dnb-bass-synth-eq"])]),
      ]),
    keys: R("Short stabs or dark pads, filtered and layered behind the bass", V("stab-and-pad",
      "Short saw/square stab with filter envelope through chorus and room; use sparsely.",
      [
        D("dnb-stab", "stock.synth", { waveform: "saw", cutoffHz: 1100, resonance: 0.3, attackS: 0.008, decayS: 0.22, sustain: 0.26, releaseS: 0.2, osc2Wave: "square", osc2DetuneCents: 8, osc2Level: 0.3, unisonVoices: 2, unisonDetuneCents: 8, unisonSpread: 0.45, filterEnvAmount: 1800, filterDecayS: 0.18, filterSustain: 0.15 }),
        D("dnb-stab-chorus", "stock.chorus", { rateHz: 0.55, depthMs: 3.6, voices: 2, mix: 0.32, stereo: true }),
        D("dnb-stab-room", "stock.reverb", { algorithm: "room", preDelayMs: 20, decayS: 1.2, dampingDb: 7, lowCutHz: 220, width: 1.25, mix: 0.24 }),
      ],
      [C("dnb-keys-chain", ["dnb-stab", "dnb-stab-chorus", "dnb-stab-room"])]),
      [
        V("rave-organ", "DSL organ stab with bright drawbars and short decay through a delay throw.",
          [
            P("dnb-organ", "organ", { sub: 0.35, quint: 0.3, octave: 0.55, tierce: 0.4, upper: 0.35, percussion: 0.55, click: 0.3, bright: 1.3, drive: 0.55, decay: 0.18 }),
            D("dnb-organ-delay", "stock.delay", { time: "1/8.", feedback: 0.26, pingPong: true, hpHz: 400, lpHz: 5200, mix: 0.22 }),
          ],
          [C("dnb-keys-chain", ["dnb-organ", "dnb-organ-delay"])]),
        V("dark-supersaw-pad", "Wide dark supersaw pad with slow attack for intros and breakdowns.",
          [
            P("dnb-pad", "supersaw_pad", { detune: 0.022, cutoff: 1100, attack: 0.45, release: 1.8, drift: 0.006 }),
            D("dnb-pad-chorus", "stock.chorus", { rateHz: 0.3, depthMs: 5.5, voices: 3, mix: 0.38, stereo: true }),
            D("dnb-pad-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 45, decayS: 2.8, dampingDb: 9, lowCutHz: 240, width: 1.4, mix: 0.38 }),
          ],
          [C("dnb-keys-chain", ["dnb-pad", "dnb-pad-chorus", "dnb-pad-plate"])]),
      ]),
    lead: R("Rave stab, vocal shout or dark arp motif with tight echo", V("rave-vocal-stab",
      "DSL formant shout through distortion, chorus and 1/8 delay for classic rave hooks.",
      [
        P("dnb-lead-vox", "formant_vox", { morph: 0.15, morphRate: 2.4, morphDepth: 0.2, breath: 0.12, formantQ: 7.5, vibrato: 0.004, attack: 0.01, release: 0.12 }),
        D("dnb-lead-sat", "stock.saturation", { mode: "soft", driveDb: 4, toneHz: 5500, outputDb: -1.5, mix: 0.6 }),
        D("dnb-lead-delay", "stock.delay", { time: "1/8", feedback: 0.28, pingPong: true, hpHz: 450, lpHz: 5200, mix: 0.24 }),
      ],
      [C("dnb-lead-chain", ["dnb-lead-vox", "dnb-lead-sat", "dnb-lead-delay"])]),
      [
        V("dark-saw-arp", "Detuned saw arp lead with resonant filter and dotted delay.",
          [
            D("dnb-lead-arp", "stock.synth", { waveform: "saw", cutoffHz: 1500, resonance: 0.46, attackS: 0.004, decayS: 0.14, sustain: 0.3, releaseS: 0.12, glideMs: 24, osc2Wave: "saw", osc2DetuneCents: 14, osc2Level: 0.4, unisonVoices: 3, unisonDetuneCents: 11, unisonSpread: 0.55, filterEnvAmount: 2600, filterDecayS: 0.12, filterSustain: 0.1, velCutoff: 900 }),
            D("dnb-lead-delay", "stock.delay", { time: "1/8.", feedback: 0.32, pingPong: true, hpHz: 450, lpHz: 4800, mix: 0.25 }),
          ],
          [C("dnb-lead-chain", ["dnb-lead-arp", "dnb-lead-delay"])]),
        V("pluck-reese-lead", "Karplus pluck with chorus and long room for liquid DnB melodies.",
          [
            P("dnb-lead-ks", "ks_pluck", { damping: 0.56, decay: 1.4, pick: 0.68 }),
            D("dnb-lead-chorus", "stock.chorus", { rateHz: 0.7, depthMs: 3.5, voices: 2, mix: 0.3, stereo: true }),
            D("dnb-lead-room", "stock.reverb", { algorithm: "room", preDelayMs: 30, decayS: 1.8, dampingDb: 7, lowCutHz: 300, width: 1.25, mix: 0.28 }),
          ],
          [C("dnb-lead-chain", ["dnb-lead-ks", "dnb-lead-chorus", "dnb-lead-room"])]),
      ]),
    texture: R("Risers, reverse swells, dark plates and filtered noise", V("sweep-and-plate",
      "Dark plate plus dotted delay for stabs and snares.",
      [
        D("dnb-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 28, decayS: 2.1, dampingDb: 8, lowCutHz: 260, width: 1.3, mix: 1 }),
        D("dnb-delay", "stock.delay", { time: "1/8.", feedback: 0.34, pingPong: true, hpHz: 400, lpHz: 4800, mix: 1 }),
      ],
      [C("dnb-fx-chain", ["dnb-plate", "dnb-delay"])]),
      [
        V("riser-into-drop", "DSL noise riser with fast resonance for 8-bar builds before the drop.",
          [
            P("dnb-riser", "noise_riser", { rise: 3.5, startHz: 420, endHz: 9000, q: 6, air: 0.3, tail: 0.04 }),
            D("dnb-riser-sat", "stock.saturation", { mode: "soft", driveDb: 3, toneHz: 9000, outputDb: -1, mix: 0.6 }),
          ],
          [C("dnb-fx-chain", ["dnb-riser", "dnb-riser-sat"])]),
        V("reverse-swell", "DSL reverse swell with long plate for breakdown-to-drop transitions.",
          [
            P("dnb-swell", "reverse_swell", { swell: 1.8, tone: 2200, air: 0.45, octave: 0.55, cut: 0.04 }),
            D("dnb-swell-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 70, decayS: 3.2, dampingDb: 7, lowCutHz: 350, width: 1.45, mix: 1 }),
          ],
          [C("dnb-fx-chain", ["dnb-swell", "dnb-swell-plate"])]),
      ]),
    bus: R("Punchy glue compression, saturation and limiter for loudness without clipping", V("punch-glue",
      "Fast 4:1 glue with soft saturation before -1 dBTP limiter.",
      [
        D("dnb-glue", "stock.compressor", { thresholdDbfs: -17, ratio: 3.5, kneeDb: 4, attackMs: 12, releaseMs: 110, makeupDb: 2, mix: 0.7 }),
        D("dnb-bus-sat", "stock.saturation", { mode: "soft", driveDb: 3, toneHz: 9000, oversample: true, outputDb: -1, mix: 0.65 }),
        D("dnb-limiter", "stock.limiter", { inputGainDb: 0.5, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 80 }),
      ],
      [C("dnb-master-chain", ["dnb-glue", "dnb-bus-sat", "dnb-limiter"])]),
      [
        V("clean-master", "Lighter glue and open top for liquid/soulful DnB.",
          [
            D("dnb-glue-soft", "stock.compressor", { thresholdDbfs: -18, ratio: 2.2, kneeDb: 6, attackMs: 18, releaseMs: 150, makeupDb: 1, mix: 0.6 }),
            D("dnb-limiter", "stock.limiter", { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 110 }),
          ],
          [C("dnb-master-chain", ["dnb-glue-soft", "dnb-limiter"])]),
      ]),
  },
}
