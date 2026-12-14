// Ambient palette: slow shimmer/supersaw pads, grainy textures, long plate and shimmer-ish delay, almost no transient.
const D = (id, type, params) => ({ id, type, params })
const P = (id, patch, params) => ({ id, type: "dsl", patch, params })
const C = (id, order) => ({ id, order })
const V = (name, description, devices, chains) => ({ name, description, devices, chains })
const R = (summary, def, signatures) => ({ summary, default: def, signatures })

return {
  genre: "ambient",
  bpm: [60, 82],
  feel: "Beatless or slow pulse; long attacks and tails, soft harmonics, wide reverb and delay, no transients.",
  identity: [
    "Slow-attack supersaw/shimmer pad with gentle drift",
    "Grainy granular cloud texture and airy noise beds",
    "Long plate reverb (6–12 s) and filtered octave shimmer delay",
  ],
  avoid: [
    "Punchy kick/house bass palette or short plucky EDM saws",
    "Dry close drums or narrow mono mix",
    "Same bright 4 kHz saw chord in every section; evolve slowly",
  ],
  roles: {
    drums: R("Soft pulse/percussion, no punchy kit; use felt mallets or distant thump", V("distant-felt-pulse",
      "Soft low tom pulse, brushed shaker noise and long room; use sparsely every 2–4 bars.",
      [
        D("ambient-pulse", "stock.drum", { mode: "tom", pitchHz: 68, pitchDecayMs: 180, bodyDecayMs: 280, noise: 0.08, noiseDecayMs: 90, toneHz: 420, velPitch: 2, velDecay: 0.5 }),
        D("ambient-brush", "stock.drum", { mode: "hat", pitchHz: 3800, pitchDecayMs: 75, bodyDecayMs: 90, noise: 0.62, noiseDecayMs: 150, toneHz: 4200, velPitch: 1, velDecay: 0.5 }),
        D("ambient-drum-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 90, decayS: 8, dampingDb: 12, lowCutHz: 180, width: 1.5, mix: 0.55 }),
      ],
      [C("ambient-drum-chain", ["ambient-pulse"]), C("ambient-brush-chain", ["ambient-brush", "ambient-drum-plate"])]),
      [
        V("heartbeat-sub", "Very soft sine-like kick pulse with long room; felt more than heard.",
          [
            D("ambient-heart", "stock.drum", { mode: "kick", pitchHz: 46, pitchDecayMs: 90, bodyDecayMs: 220, noise: 0.02, noiseDecayMs: 40, toneHz: 300, velDecay: 0.4 }),
            D("ambient-heart-room", "stock.reverb", { algorithm: "room", preDelayMs: 70, decayS: 6, dampingDb: 14, lowCutHz: 150, width: 1.4, mix: 0.4 }),
          ],
          [C("ambient-drum-chain", ["ambient-heart", "ambient-heart-room"])]),
        V("wood-mallet", "DSL modal mallet with soft strike and long plate for sparse melodic punctuation.",
          [
            P("ambient-mallet", "steel_marimba", { material: 0.5, decay: 2.6, bright: 0.6, strike: 0.2, detune: 0.8 }),
            D("ambient-mallet-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 110, decayS: 9, dampingDb: 11, lowCutHz: 250, width: 1.6, mix: 0.58 }),
          ],
          [C("ambient-drum-chain", ["ambient-mallet", "ambient-mallet-plate"])]),
      ]),
    bass: R("Deep slow sine/triangle drone, barely articulated", V("slow-sine-drone",
      "Sine/triangle sub with very slow attack and 4–6 s release, filtered dark.",
      [
        D("ambient-bass", "stock.synth", { waveform: "sine", cutoffHz: 320, resonance: 0.06, attackS: 1.2, decayS: 2.5, sustain: 0.82, releaseS: 5.5, subLevel: 0.3, osc2Wave: "triangle", osc2DetuneCents: 4, osc2Level: 0.22, glideMs: 180, lfoRate: 0.12, lfoShape: "sine", lfoDest: "cutoff", lfoAmount: 140 }),
        D("ambient-bass-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 80, decayS: 7, dampingDb: 12, lowCutHz: 120, width: 1.2, mix: 0.22 }),
      ],
      [C("ambient-bass-chain", ["ambient-bass", "ambient-bass-plate"])]),
      [
        V("hollow-choir-bass", "DSL vocal-formant low drone with breath and slow morph for sacred ambience.",
          [
            P("ambient-bass-vox", "formant_vox", { morph: 0.7, morphRate: 0.18, morphDepth: 0.25, breath: 0.3, formantQ: 4.2, vibrato: 0.004, attack: 1.4, release: 3.8 }),
            D("ambient-bass-lp", "stock.eq", { hpHz: 45, lpHz: 900, bellHz: 220, bellGainDb: 1, bellQ: 1 }),
            D("ambient-bass-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 90, decayS: 8, dampingDb: 10, lowCutHz: 120, width: 1.35, mix: 0.3 }),
          ],
          [C("ambient-bass-chain", ["ambient-bass-vox", "ambient-bass-lp", "ambient-bass-plate"])]),
        V("harmonics-drone", "DSL small-speaker sub with harmonics, long slow envelope for speaker-safe drones.",
          [
            P("ambient-bass-subharm", "sub_harm", { harmonics: 0.45, drive: 0.6, tone: 500, decay: 3.5, punch: 0 }),
            D("ambient-bass-tape", "stock.tape", { driveDb: 2, wowDepthMs: 0.4, wowRateHz: 0.15, flutterDepthMs: 0, flutterRateHz: 4, hissLevel: 0.02, toneHz: 3200 }),
          ],
          [C("ambient-bass-chain", ["ambient-bass-subharm", "ambient-bass-tape"])]),
      ]),
    keys: R("Slow evolving supersaw/shimmer pad, wide and distant", V("shimmer-supersaw",
      "DSL shimmer pad layered with a soft detuned supersaw through slow chorus, plate and shimmer delay.",
      [
        P("ambient-shimmer", "shimmer_pad", { shimmer: 0.6, cloud: 0.5, sizeMs: 260, feedback: 0.58, cutoff: 2600, attack: 1.4, release: 4.5 }),
        P("ambient-supersaw", "supersaw_pad", { detune: 0.02, cutoff: 1700, attack: 1.1, release: 4, drift: 0.006 }),
        D("ambient-pad-chorus", "stock.chorus", { rateHz: 0.18, depthMs: 9, voices: 4, mix: 0.45, stereo: true }),
        D("ambient-pad-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 110, decayS: 10, dampingDb: 10, lowCutHz: 160, width: 1.6, mix: 0.58 }),
        D("ambient-pad-delay", "stock.delay", { time: "1/2", feedback: 0.58, pingPong: true, hpHz: 320, lpHz: 3200, mix: 0.34 }),
      ],
      [C("ambient-keys-chain", ["ambient-supersaw", "ambient-pad-chorus", "ambient-pad-plate", "ambient-pad-delay"]), C("ambient-shimmer-chain", ["ambient-shimmer"])]),
      [
        V("granular-cloud", "DSL granular texture pad with slow filtered plate; darker and grainier.",
          [
            P("ambient-granular", "granular_texture", { size: 0.68, drift: 0.55, tone: 1300, mix: 0.7 }),
            D("ambient-granular-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 140, decayS: 12, dampingDb: 13, lowCutHz: 180, width: 1.65, mix: 0.62 }),
          ],
          [C("ambient-keys-chain", ["ambient-granular", "ambient-granular-plate"])]),
        V("airy-glass-keys", "DSL Rhodes keys through huge plate and long ping-pong delay, sparse and fragile.",
          [
            P("ambient-rhodes", "rhodes_tine", { index: 1.6, decay: 3.4, bell: 0.5, bark: 0.18, tremRate: 2.2, tremDepth: 0.25, bright: 0.75 }),
            D("ambient-rhodes-chorus", "stock.chorus", { rateHz: 0.22, depthMs: 7.5, voices: 3, mix: 0.4, stereo: true }),
            D("ambient-rhodes-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 120, decayS: 9, dampingDb: 9, lowCutHz: 220, width: 1.5, mix: 0.55 }),
            D("ambient-rhodes-delay", "stock.delay", { time: "1/4.", feedback: 0.52, pingPong: true, hpHz: 400, lpHz: 3600, mix: 0.32 }),
          ],
          [C("ambient-keys-chain", ["ambient-rhodes", "ambient-rhodes-chorus", "ambient-rhodes-plate", "ambient-rhodes-delay"])]),
        V("stock-slow-pad", "Stock supersaw-like slow pad through chorus, plate and shimmer delay (no DSL required).",
          [
            D("ambient-keys-synth", "stock.synth", { waveform: "saw", cutoffHz: 1500, resonance: 0.12, attackS: 1.3, decayS: 1.8, sustain: 0.85, releaseS: 4.5, osc2Wave: "saw", osc2DetuneCents: -11, osc2Level: 0.4, unisonVoices: 5, unisonDetuneCents: 14, unisonSpread: 0.7, filterEnvAmount: 700, filterAttackS: 1.1, filterDecayS: 1.5, filterSustain: 0.6, lfoRate: 0.13, lfoShape: "sine", lfoDest: "cutoff", lfoAmount: 250 }),
            D("ambient-keys-synth-chorus", "stock.chorus", { rateHz: 0.18, depthMs: 9, voices: 4, mix: 0.45, stereo: true }),
            D("ambient-keys-synth-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 110, decayS: 10, dampingDb: 10, lowCutHz: 160, width: 1.6, mix: 0.58 }),
            D("ambient-keys-synth-delay", "stock.delay", { time: "1/2", feedback: 0.58, pingPong: true, hpHz: 320, lpHz: 3200, mix: 0.34 }),
          ],
          [C("ambient-keys-chain", ["ambient-keys-synth", "ambient-keys-synth-chorus", "ambient-keys-synth-plate", "ambient-keys-synth-delay"])]),
      ]),
    lead: R("Distant bell or breathy voice motif with long tails", V("distant-bell",
      "DSL plucked bell through long plate and quarter-note ping-pong delay; few notes, long gaps.",
      [
        P("ambient-lead-bell", "plucked_bell", { decay: 3.4, bright: 0.7, inharm: 0.14, strike: 0.25 }),
        D("ambient-lead-delay", "stock.delay", { time: "1/4", feedback: 0.58, pingPong: true, hpHz: 380, lpHz: 3200, mix: 0.38 }),
        D("ambient-lead-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 130, decayS: 11, dampingDb: 10, lowCutHz: 250, width: 1.6, mix: 0.55 }),
      ],
      [C("ambient-lead-chain", ["ambient-lead-bell", "ambient-lead-delay", "ambient-lead-plate"])]),
      [
        V("breathy-voice", "DSL formant voice with slow vowel morph and huge plate; wordless choir hook.",
          [
            P("ambient-lead-vox", "formant_vox", { morph: 0.45, morphRate: 0.14, morphDepth: 0.3, breath: 0.5, formantQ: 4.8, vibrato: 0.004, attack: 0.7, release: 2.4 }),
            D("ambient-lead-chorus", "stock.chorus", { rateHz: 0.2, depthMs: 8, voices: 3, mix: 0.42, stereo: true }),
            D("ambient-lead-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 140, decayS: 12, dampingDb: 9, lowCutHz: 240, width: 1.6, mix: 0.6 }),
          ],
          [C("ambient-lead-chain", ["ambient-lead-vox", "ambient-lead-chorus", "ambient-lead-plate"])]),
        V("soft-flute-motif", "Sine/triangle flute with breath noise and long reverb, gentle vibrato.",
          [
            D("ambient-lead-flute", "stock.synth", { waveform: "sine", cutoffHz: 1800, resonance: 0.08, attackS: 0.45, decayS: 1.2, sustain: 0.75, releaseS: 2.8, osc2Wave: "triangle", osc2DetuneCents: 3, osc2Level: 0.2, noiseLevel: 0.12, glideMs: 120, lfoRate: 4.2, lfoShape: "sine", lfoDest: "pitch", lfoAmount: 14 }),
            D("ambient-lead-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 120, decayS: 10, dampingDb: 10, lowCutHz: 260, width: 1.55, mix: 0.56 }),
          ],
          [C("ambient-lead-chain", ["ambient-lead-flute", "ambient-lead-plate"])]),
      ]),
    texture: R("Granular air bed, reverse swells and long dark rooms", V("cloud-bed",
      "DSL granular texture through a 12 s plate and slow filtered delay; the ambient weather system.",
      [
        P("ambient-cloud", "granular_texture", { size: 0.85, drift: 0.7, tone: 1100, mix: 0.78 }),
        D("ambient-cloud-delay", "stock.delay", { time: "1/2", feedback: 0.64, pingPong: true, hpHz: 280, lpHz: 2800, mix: 0.4 }),
        D("ambient-cloud-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 150, decayS: 12, dampingDb: 12, lowCutHz: 180, width: 1.7, mix: 0.65 }),
      ],
      [C("ambient-fx-chain", ["ambient-cloud", "ambient-cloud-delay", "ambient-cloud-plate"])]),
      [
        V("reverse-bloom", "DSL reverse swell with long plate and octave air, used before section changes.",
          [
            P("ambient-swell", "reverse_swell", { swell: 3.2, tone: 1600, air: 0.55, octave: 0.55, cut: 0.1 }),
            D("ambient-swell-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 160, decayS: 14, dampingDb: 10, lowCutHz: 220, width: 1.7, mix: 0.62 }),
          ],
          [C("ambient-fx-chain", ["ambient-swell", "ambient-swell-plate"])]),
        V("slow-air-sweep", "DSL long noise riser with gentle resonance, very slow and wide.",
          [
            P("ambient-riser", "noise_riser", { rise: 5.5, startHz: 140, endHz: 2600, q: 2.4, air: 0.55, tail: 0.18 }),
            D("ambient-riser-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 140, decayS: 13, dampingDb: 11, lowCutHz: 200, width: 1.65, mix: 0.6 }),
          ],
          [C("ambient-fx-chain", ["ambient-riser", "ambient-riser-plate"])]),
      ]),
    bus: R("Gentle glue, wide plate and transparent limiter; no heavy saturation", V("transparent-glue",
      "Very gentle 1.6:1 glue and limiter; preserves long tails and wide stereo.",
      [
        D("ambient-glue", "stock.compressor", { thresholdDbfs: -22, ratio: 1.6, kneeDb: 10, attackMs: 45, releaseMs: 350, makeupDb: 1, mix: 0.45 }),
        D("ambient-limiter", "stock.limiter", { inputGainDb: 0, ceilingDbtp: -1.5, lookaheadMs: 6, releaseMs: 220 }),
      ],
      [C("ambient-master-chain", ["ambient-glue", "ambient-limiter"])]),
      [
        V("wide-plate-master", "Master plate and high-pass for airy width without muddy low end.",
          [
            D("ambient-master-eq", "stock.eq", { hpHz: 32, lpHz: 15500, bellHz: 300, bellGainDb: -1, bellQ: 1 }),
            D("ambient-master-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 120, decayS: 11, dampingDb: 12, lowCutHz: 300, width: 1.5, mix: 0.18 }),
            D("ambient-limiter", "stock.limiter", { inputGainDb: 0, ceilingDbtp: -1.5, lookaheadMs: 6, releaseMs: 240 }),
          ],
          [C("ambient-master-chain", ["ambient-master-eq", "ambient-master-plate", "ambient-limiter"])]),
      ]),
  },
}
