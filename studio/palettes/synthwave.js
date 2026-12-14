// Synthwave palette: PWM brass + detuned lead, gated-reverb snare, analog saw bass, neon delays and wide pads.
const D = (id, type, params) => ({ id, type, params })
const P = (id, patch, params) => ({ id, type: "dsl", patch, params })
const C = (id, order) => ({ id, order })
const V = (name, description, devices, chains) => ({ name, description, devices, chains })
const R = (summary, def, signatures) => ({ summary, default: def, signatures })

return {
  genre: "synthwave",
  bpm: [96, 112],
  feel: "Retro-futurist 100 BPM pulse; gated snare on 2/4, analog saw bass, PWM brass, detuned lead and neon delay tails.",
  identity: [
    "Gated-reverb snare (stock.reverb + stock.gate keyed by the snare)",
    "PWM brass / detuned unison lead with chorus and dotted-eighth delay",
    "Analog saw bass with sidechain pump, wide pad, arpeggio shimmer",
  ],
  avoid: [
    "Modern trap 808 slides or ultra-dark sub-only bass",
    "Dry unprocessed snare and narrow mono synths",
    "Lo-fi tape wobble on the whole mix",
  ],
  roles: {
    drums: R("Punchy analog kick, 80s snare with gated reverb, tight hats", V("gated-80s-kit",
      "54 Hz kick, 180 Hz snare sent to a plate reverb through a stock.gate for the classic gated tail.",
      [
        D("synthwave-kick", "stock.drum", { mode: "kick", pitchHz: 52, pitchDecayMs: 96, bodyDecayMs: 165, noise: 0.11, noiseDecayMs: 26, toneHz: 1350, velPitch: 2, velDecay: 0.15 }),
        D("synthwave-snare", "stock.drum", { mode: "snare", pitchHz: 180, pitchDecayMs: 108, bodyDecayMs: 130, noise: 0.8, noiseDecayMs: 175, toneHz: 1950, velPitch: 2, velDecay: 0.2 }),
        D("synthwave-snare-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 24, decayS: 2.6, dampingDb: 6, lowCutHz: 240, width: 1.25, mix: 0.42 }),
        D("synthwave-snare-gate", "stock.gate", { thresholdDbfs: -34, attackMs: 1, holdMs: 180, releaseMs: 85, rangeDb: -46 }),
        D("synthwave-hat", "stock.drum", { mode: "hat", pitchHz: 7600, pitchDecayMs: 24, bodyDecayMs: 28, noise: 0.9, noiseDecayMs: 40, toneHz: 10000, velPitch: 1, velDecay: 0.15 }),
      ],
      [C("synthwave-kick-chain", ["synthwave-kick"]), C("synthwave-snare-chain", ["synthwave-snare", "synthwave-snare-plate", "synthwave-snare-gate"]), C("synthwave-hat-chain", ["synthwave-hat"])]),
      [
        V("simmon-snare", "Tight gated snare with shorter hold and gated DSL clap layer; brighter kick click.",
          [
            P("synthwave-clap", "clap", { cutoff: 1600, decay: 0.14, spread: 0.012, q: 2.3 }),
            P("synthwave-big-reverb", "gated_reverb", { gate: 0.2, feedback: 0.7, tone: 0.38, mix: 0.55, threshold: 0.03 }),
            D("synthwave-kick-bright", "stock.drum", { mode: "kick", pitchHz: 55, pitchDecayMs: 82, bodyDecayMs: 140, noise: 0.18, noiseDecayMs: 20, toneHz: 1900, velDecay: 0.1 }),
            D("synthwave-snare-tight", "stock.drum", { mode: "snare", pitchHz: 192, pitchDecayMs: 92, bodyDecayMs: 115, noise: 0.86, noiseDecayMs: 150, toneHz: 2200, velDecay: 0.2 }),
          ],
          [C("synthwave-kick-chain", ["synthwave-kick-bright"]), C("synthwave-snare-chain", ["synthwave-snare-tight", "synthwave-big-reverb"]), C("synthwave-clap-chain", ["synthwave-clap"])]),
        V("electronic-toms", "DSL clap layered with tom fills and a roomier snare for dramatic choruses.",
          [
            D("synthwave-tom-hi", "stock.drum", { mode: "tom", pitchHz: 165, pitchDecayMs: 120, bodyDecayMs: 180, noise: 0.12, noiseDecayMs: 55, toneHz: 1200, velPitch: 8, velDecay: 0.4 }),
            D("synthwave-tom-lo", "stock.drum", { mode: "tom", pitchHz: 110, pitchDecayMs: 150, bodyDecayMs: 220, noise: 0.1, noiseDecayMs: 65, toneHz: 950, velPitch: 8, velDecay: 0.45 }),
            D("synthwave-room", "stock.reverb", { algorithm: "room", preDelayMs: 20, decayS: 1.6, dampingDb: 6, lowCutHz: 240, width: 1.2, mix: 0.22 }),
          ],
          [C("synthwave-tom-chain", ["synthwave-tom-hi"]), C("synthwave-tom-lo-chain", ["synthwave-tom-lo", "synthwave-room"])]),
      ]),
    bass: R("Analog saw/square bass with short-decay envelope, sidechain pumped", V("analog-saw-bass",
      "Saw bass with a fast filter envelope, sub layer and subtle drive; sits under the kick.",
      [
        D("synthwave-bass", "stock.synth", { waveform: "saw", cutoffHz: 540, resonance: 0.3, attackS: 0.005, decayS: 0.2, sustain: 0.5, releaseS: 0.18, subLevel: 0.5, osc2Wave: "square", osc2DetuneCents: 5, osc2Level: 0.3, filterEnvAmount: 1500, filterDecayS: 0.16, filterSustain: 0.18, velCutoff: 500 }),
        D("synthwave-bass-sat", "stock.saturation", { mode: "soft", driveDb: 3, toneHz: 3200, outputDb: -1, mix: 0.6 }),
        D("synthwave-bass-eq", "stock.eq", { hpHz: 34, lpHz: 4200, bellHz: 105, bellGainDb: 2, bellQ: 1.2 }),
      ],
      [C("synthwave-bass-chain", ["synthwave-bass", "synthwave-bass-sat", "synthwave-bass-eq"])]),
      [
        V("octave-pulse-bass", "Driving pulse/square bass with octave oscillator and slower filter decay for choruses.",
          [
            D("synthwave-bass-pulse", "stock.synth", { waveform: "square", cutoffHz: 620, resonance: 0.22, attackS: 0.004, decayS: 0.24, sustain: 0.55, releaseS: 0.16, pulseWidth: 0.38, subLevel: 0.42, osc2Wave: "saw", osc2DetuneCents: 12, osc2Level: 0.32, unisonVoices: 2, unisonDetuneCents: 5, unisonSpread: 0.25, filterEnvAmount: 1200, filterDecayS: 0.22, filterSustain: 0.2 }),
            D("synthwave-bass-chorus", "stock.chorus", { rateHz: 0.35, depthMs: 2.4, voices: 2, mix: 0.18, stereo: false }),
          ],
          [C("synthwave-bass-chain", ["synthwave-bass-pulse", "synthwave-bass-chorus"])]),
        V("warm-sub-bass", "Rounder triangle/sine bass with small-speaker harmonics for ballads and intros.",
          [
            P("synthwave-sub", "sub_harm", { harmonics: 0.42, drive: 1.0, tone: 950, decay: 1.2, punch: 0.2 }),
            D("synthwave-bass-tape", "stock.tape", { driveDb: 3, wowDepthMs: 0.25, wowRateHz: 0.35, flutterDepthMs: 0.04, flutterRateHz: 6, hissLevel: 0.02, toneHz: 5200 }),
          ],
          [C("synthwave-bass-chain", ["synthwave-sub", "synthwave-bass-tape"])]),
      ]),
    keys: R("PWM brass chords and wide detuned pads through chorus", V("pwm-brass-chords",
      "DSL PWM brass chords with slow LFO pulse-width movement through chorus and plate.",
      [
        P("synthwave-brass", "pwm_brass", { width: 0.34, pwmRate: 0.55, pwmDepth: 0.24, detune: 8, cutoff: 650, envAmount: 2200, envDecay: 0.38, attack: 0.04, release: 0.4, drive: 0.55 }),
        D("synthwave-brass-chorus", "stock.chorus", { rateHz: 0.45, depthMs: 4.8, voices: 3, mix: 0.36, stereo: true }),
        D("synthwave-brass-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 36, decayS: 2.2, dampingDb: 7, lowCutHz: 260, width: 1.3, mix: 0.26 }),
        D("synthwave-brass-delay", "stock.delay", { time: "1/8.", feedback: 0.32, pingPong: true, hpHz: 350, lpHz: 4800, mix: 0.22 }),
      ],
      [C("synthwave-keys-chain", ["synthwave-brass", "synthwave-brass-chorus", "synthwave-brass-plate", "synthwave-brass-delay"])]),
      [
        V("neon-supersaw-pad", "DSL supersaw pad with bright cutoff through slow chorus and plate; wide 8-bar bed.",
          [
            P("synthwave-pad", "supersaw_pad", { detune: 0.018, cutoff: 2800, attack: 0.35, release: 1.6, drift: 0.005 }),
            D("synthwave-pad-chorus", "stock.chorus", { rateHz: 0.32, depthMs: 6.5, voices: 4, mix: 0.42, stereo: true }),
            D("synthwave-pad-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 48, decayS: 3.2, dampingDb: 8, lowCutHz: 240, width: 1.45, mix: 0.4 }),
          ],
          [C("synthwave-keys-chain", ["synthwave-pad", "synthwave-pad-chorus", "synthwave-pad-plate"])]),
        V("glass-rhodes", "DSL Rhodes keys with tremolo through chorus and delay for night-drive verses.",
          [
            P("synthwave-rhodes", "rhodes_tine", { index: 2.3, decay: 2.1, bell: 0.45, bark: 0.3, tremRate: 4.2, tremDepth: 0.28, bright: 0.95 }),
            D("synthwave-rhodes-chorus", "stock.chorus", { rateHz: 0.5, depthMs: 4, voices: 2, mix: 0.34, stereo: true }),
            D("synthwave-rhodes-delay", "stock.delay", { time: "1/8", feedback: 0.3, pingPong: true, hpHz: 350, lpHz: 4200, mix: 0.24 }),
          ],
          [C("synthwave-keys-chain", ["synthwave-rhodes", "synthwave-rhodes-chorus", "synthwave-rhodes-delay"])]),
        V("stock-pwm-brass", "Stock-only pulse/saw brass chords with filter envelope through chorus and plate.",
          [
            D("synthwave-brass-synth", "stock.synth", { waveform: "pulse", cutoffHz: 680, resonance: 0.22, attackS: 0.045, decayS: 0.3, sustain: 0.78, releaseS: 0.38, pulseWidth: 0.36, osc2Wave: "saw", osc2DetuneCents: 8, osc2Level: 0.32, unisonVoices: 2, unisonDetuneCents: 8, unisonSpread: 0.5, filterEnvAmount: 2100, filterAttackS: 0.03, filterDecayS: 0.36, filterSustain: 0.35, lfoRate: 0.55, lfoShape: "sine", lfoDest: "pulseWidth", lfoAmount: 140 }),
            D("synthwave-brass-synth-chorus", "stock.chorus", { rateHz: 0.45, depthMs: 4.8, voices: 3, mix: 0.36, stereo: true }),
            D("synthwave-brass-synth-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 36, decayS: 2.2, dampingDb: 7, lowCutHz: 260, width: 1.3, mix: 0.26 }),
            D("synthwave-brass-synth-delay", "stock.delay", { time: "1/8.", feedback: 0.32, pingPong: true, hpHz: 350, lpHz: 4800, mix: 0.22 }),
          ],
          [C("synthwave-keys-chain", ["synthwave-brass-synth", "synthwave-brass-synth-chorus", "synthwave-brass-synth-plate", "synthwave-brass-synth-delay"])]),
      ]),
    lead: R("Detuned PWM/saw lead with vibrato, glide, chorus and dotted delay", V("pwm-unison-lead",
      "DSL PWM brass lead with unison-like detune through chorus and dotted-eighth delay; the neon hook.",
      [
        P("synthwave-lead", "pwm_brass", { width: 0.42, pwmRate: 0.85, pwmDepth: 0.3, detune: 12, cutoff: 1900, envAmount: 2400, envDecay: 0.5, attack: 0.02, release: 0.42, drive: 0.7 }),
        D("synthwave-lead-chorus", "stock.chorus", { rateHz: 0.62, depthMs: 4.5, voices: 3, mix: 0.34, stereo: true }),
        D("synthwave-lead-delay", "stock.delay", { time: "1/8.", feedback: 0.38, pingPong: true, hpHz: 450, lpHz: 5400, mix: 0.3 }),
        D("synthwave-lead-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 40, decayS: 2.4, dampingDb: 7, lowCutHz: 320, width: 1.35, mix: 0.26 }),
      ],
      [C("synthwave-lead-chain", ["synthwave-lead", "synthwave-lead-chorus", "synthwave-lead-delay", "synthwave-lead-plate"])]),
      [
        V("unison-saw-lead", "Stratospheric detuned saw lead with glide and vibrato for the chorus hook.",
          [
            D("synthwave-lead-saw", "stock.synth", { waveform: "saw", cutoffHz: 2900, resonance: 0.26, attackS: 0.014, decayS: 0.25, sustain: 0.7, releaseS: 0.35, glideMs: 48, osc2Wave: "saw", osc2DetuneCents: 11, osc2Level: 0.45, unisonVoices: 4, unisonDetuneCents: 13, unisonSpread: 0.65, filterEnvAmount: 2400, filterDecayS: 0.35, filterSustain: 0.45, lfoRate: 5.2, lfoShape: "sine", lfoDest: "pitch", lfoAmount: 28 }),
            D("synthwave-lead-chorus", "stock.chorus", { rateHz: 0.58, depthMs: 5, voices: 3, mix: 0.36, stereo: true }),
            D("synthwave-lead-delay", "stock.delay", { time: "1/8.", feedback: 0.4, pingPong: true, hpHz: 400, lpHz: 5600, mix: 0.32 }),
          ],
          [C("synthwave-lead-chain", ["synthwave-lead-saw", "synthwave-lead-chorus", "synthwave-lead-delay"])]),
        V("arp-sequence", "Sparkling octave arpeggio voice through a long ping-pong delay.",
          [
            P("synthwave-arp", "plucked_bell", { decay: 0.45, bright: 1.2, inharm: 0.06, strike: 0.5 }),
            D("synthwave-arp-delay", "stock.delay", { time: "1/8.", feedback: 0.44, pingPong: true, hpHz: 500, lpHz: 6200, mix: 0.36 }),
          ],
          [C("synthwave-lead-chain", ["synthwave-arp", "synthwave-arp-delay"])]),
      ]),
    texture: R("Plate returns, neon delays, reverse swells and risers", V("plate-and-neon-delay",
      "Big plate return plus ping-pong dotted delay; sends for drums/keys/lead.",
      [
        D("synthwave-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 42, decayS: 2.8, dampingDb: 6, lowCutHz: 240, width: 1.35, mix: 1 }),
        D("synthwave-delay", "stock.delay", { time: "1/8.", feedback: 0.42, pingPong: true, hpHz: 380, lpHz: 5600, mix: 1 }),
      ],
      [C("synthwave-fx-chain", ["synthwave-plate", "synthwave-delay"])]),
      [
        V("reverse-swell", "DSL reverse swell into the chorus with plate wash.",
          [
            P("synthwave-swell", "reverse_swell", { swell: 1.5, tone: 2000, air: 0.4, octave: 0.55, cut: 0.05 }),
            D("synthwave-swell-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 80, decayS: 3.4, dampingDb: 7, lowCutHz: 300, width: 1.45, mix: 1 }),
          ],
          [C("synthwave-fx-chain", ["synthwave-swell", "synthwave-swell-plate"])]),
        V("noise-riser", "DSL riser for the pre-chorus build.",
          [
            P("synthwave-riser", "noise_riser", { rise: 2, startHz: 320, endHz: 7200, q: 4.5, air: 0.35, tail: 0.05 }),
            D("synthwave-riser-delay", "stock.delay", { time: "1/8.", feedback: 0.3, pingPong: true, hpHz: 450, lpHz: 6500, mix: 0.24 }),
          ],
          [C("synthwave-fx-chain", ["synthwave-riser", "synthwave-riser-delay"])]),
      ]),
    bus: R("Warm 2:1 glue, tape/soft saturation and limiter; mid-forward retro sheen", V("retro-glue",
      "Gentle glue compressor, tape warmth and -1 dBTP limiter.",
      [
        D("synthwave-glue", "stock.compressor", { thresholdDbfs: -16, ratio: 2, kneeDb: 6, attackMs: 20, releaseMs: 180, makeupDb: 1.5, mix: 0.65 }),
        D("synthwave-bus-tape", "stock.tape", { driveDb: 3, wowDepthMs: 0.2, wowRateHz: 0.5, flutterDepthMs: 0.03, flutterRateHz: 6, hissLevel: 0.02, toneHz: 9000 }),
        D("synthwave-limiter", "stock.limiter", { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 120 }),
      ],
      [C("synthwave-master-chain", ["synthwave-glue", "synthwave-bus-tape", "synthwave-limiter"])]),
      [
        V("bright-analog-master", "Soft saturation and gentle smile EQ before limiter for brighter choruses.",
          [
            D("synthwave-master-eq", "stock.eq", { hpHz: 30, lpHz: 17000, bellHz: 320, bellGainDb: -1, bellQ: 1.2 }),
            D("synthwave-master-sat", "stock.saturation", { mode: "soft", driveDb: 2.5, toneHz: 9500, oversample: true, outputDb: -1, mix: 0.7 }),
            D("synthwave-limiter", "stock.limiter", { inputGainDb: 0.5, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 }),
          ],
          [C("synthwave-master-chain", ["synthwave-master-eq", "synthwave-master-sat", "synthwave-limiter"])]),
      ]),
  },
}
