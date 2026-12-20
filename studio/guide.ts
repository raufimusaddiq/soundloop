// These instructions ship with the executable. They require no model,
// filesystem access, reference audio or genre-specific defaults.
import { closest, recoverable } from "./errors.ts"
const starter = "const params = {\n  cutoff: { default: 1200, min: 80, max: 12000, unit: \"Hz\" },\n  drive:  { default: 0.6,  min: 0,  max: 4,     unit: \"x\" },\n}\nconst state = { phase: 0 }\nconst delays = { flt: 8 }\nfunction voice(v, p, s, d) {\n  s.phase = fract(s.phase + v.freq / v.sr)\n  const x = saw(s.phase, v.freq / v.sr)\n  const y = svf(d.flt, x, p.cutoff, 0.35, 0)\n  return Math.tanh(y * (1 + p.drive * 3)) * adsr(v, 0.005, 0.15, 0.6, 0.25) * v.vel\n}"
export const topics = {
  instruments: {
    question: "Which sounds are available here, including synths, percussion, SFZ samples, effects and plugins?",
    actions: [
      'Start with capabilities. Search by sound or role (bass, drums, pad, guitar, delay), add session for project assets, and design at least one brief-specific dsl voice for the signature sound (hook, low end or drums) before arranging. Example dsl probe first (inline source; add stereo return [left,right] from voice if needed): ' + JSON.stringify({ session: "ID", source: starter, textOnly: true }) + '. Test the intended pitches and velocities.',
      'Example stock.multisampler probe second for a generated SFZ preset or inline gen/ SFZ: {"session":"ID","chain":[{"id":"test","type":"stock.multisampler","preset":"stock.keys","params":{}}],"textOnly":true}. Stock SFZ presets and inline gen/ SFZ use procedurally generated samples, not recordings; use them only as references or placeholders when the brief asks or a sound is not needed.',
      "Read built-in patches with patches/patch as technique references, then adapt their character into your own dsl voice rather than choosing a default. Use stock FX (stock.eq, stock.compressor, stock.saturation, stock.reverb, stock.delay) for mix and master; dsl compile-checks source, lab lists modeling primitives and generate makes original one-shots, wavetables and impulses.",
      "For authorized samples, import a local SFZ with its WAV/FLAC files or use a verified instrument-pack lock. Local SF2/SF3 conversion selects a bank and program; inspect warnings.",
      "Use external plugins only when allowed. No scan means unknown availability. Verify a selected instrument with probe before composing.",
    ],
    evidence: "A catalog match is a candidate. Look for note triggers, non-silent levels, expected range and warnings in probe.",
    tools: ["capabilities", "patches", "dsl", "lab", "generate", "device", "packages", "samples", "ensure", "plugins.list", "probe"],
  },
  design: {
    question: "What makes this track's signature sound specific to the brief?",
    actions: [
      "Read the design playbook in skills/soundloop/references/taste-and-sound-identity.md, then write the brief's character and one role-specific sound sentence per part.",
      "Author or adapt at least one brief-specific dsl voice for the signature sound (usually the hook, low end or drums); start from the starter in README.md or references/sound-design.md and probe it across pitch and velocity with guide instruments.",
      "Use built-in patches as reading references for synthesis technique, not defaults to drop in. Generated SFZ presets on stock.multisampler are references or placeholders only when the brief asks or a sound is not needed. Use stock FX for mix and master.",
      "Check timbre, palette and critique; compare with contribution and preserve a deliberate A/B when two options fit.",
      "Quality bar: intentional, layered, brief-specific timbre with crafted synthesis, expressive articulation and texture — no untouched default presets. Shape tone and dynamics with purposeful, gain-staged, musically timed FX chains free of mud, clicks and aliasing.",
    ],
    evidence: "Probe output for the designed voice, timbre/palette notes, FX cleanliness and the brief's sound choices. A designed voice is not a guarantee of taste; listen when audio is available.",
    tools: ["patches", "dsl", "lab", "generate", "probe", "timbre", "palette", "critique"],
  },
  restoration: {
    question: "Is there unwanted noise in a recording, and what would cleanup remove?",
    actions: [
      "Run diagnose on the source WAV ID. Compare quiet and active passages. Evidence, thresholds and Welch metadata are included; raw psdDbfs bins require includeSpectrum:true. A harmonic series can be an instrument; do not automatically notch it.",
      "Try denoise at low strength. Its diagnosis fields describe the INPUT and processing reports changes; run diagnose on the new output for after diagnostics. Compare the new WAV ID against the source at matched level and listen for damaged attacks, quiet words and room tails.",
      "If you prefer the result, asset.adopt adds the exported WAV to the library. Point only the intended clips to the new asset with edit.",
    ],
    evidence: "Use the original and processed IDs, measurements and listening observations. A lower noise estimate alone does not show an improvement. Raw spectrum bins are opt-in with includeSpectrum:true.",
    tools: ["diagnose", "denoise", "compare", "audition", "asset.adopt", "edit"],
  },
  timeline: {
    question: "Which score positions should follow tempo and which should stay fixed?",
    actions: [
      "Start with schema. Set tempoMap, meterMap and sections on the score. Place meter changes on bar lines of the preceding meter with music.barTick(bar,score); music.bar assumes 4/4.",
      "In audioClips, anchor.tick follows musical time and anchor.frame stays at a fixed audio frame. Check comping, crossfades and warp before consolidate bakes a frame-anchored clip.",
      "Use transport.swap in a persistent MCP session for live preview. Check transport.status and compare the same bars in a bounce. Offline rendering needs no playback device.",
    ],
    evidence: "Check bar boundaries, clip extents and release tails in plan, fingerprint and review. Use exact frame limits for timed deliveries.",
    tools: ["schema", "plan", "consolidate", "transport.swap", "transport.status", "fingerprint"],
  },
  plugins: {
    question: "Which devices can this host actually run?",
    actions: [
      "Check lab.plugins.inventoryState and installed before use. An invalid inventory must be rebuilt. A verified digest does not guarantee playback. CLAP and VST3 run in separate native workers. LV2 is discovery only. Only use external devices when permitted.",
      "Check plugins.list first. Use plugins.scan only when authorized. Select a supported ID and inspect parameter IDs with plugins.describe. Pin binaryDigest; plugin paths stay on the host.",
      "Capture settings with plugins.state. For repeatable handoff, freeze the track and compare the result before packing. A scan does not prove deterministic playback.",
    ],
    evidence: "Check the current inventory, native hosts and ensure results. A .dawproject cannot reproduce arbitrary third-party device state; include stems.",
    tools: ["lab", "plugins.scan", "plugins.list", "plugins.describe", "plugins.state", "ensure", "freeze", "thaw"],
  },
  brief: {
    question: "What should the listener notice, and when?",
    actions: [
      "Name the foreground, support, space and intentional absences in each passage. Specify duration, delivery limits and playback context separately.",
      "Choose one contrast to test and mark its sectionBars. Write a preflight rubric in PsychoScript against score and review.layers.",
    ],
    evidence: "A testable intent and a transition to revisit after rendering.",
    tools: ["workflow", "schema", "preflight"],
  },
  synthesis: {
    question: "Does the instrument keep its identity across its intended range?",
    actions: [
      "Separate excitation, resonance and radiation. With probe, compare isolated notes at different pitches and velocities. Leave gaps for release.",
      "For stereo DSP return [left,right] from voice. For wavetable synthesis declare tables and use readTable or readTable2D. For authorized sample material, stock.multisampler supports SFZ and locked packs.",
      "Test coupledBody with coupling zero and then enabled. Compare source and body decay. Vary drive separately to hear or measure material-dependent pitch shifts.",
      "Compare fundamental and upper partial energy early and late. A peak moving with pitch suggests a harmonic; a fixed peak suggests a body mode. Confirm with an impulse before changing damping.",
      "Vary one control at a time. Inspect DC and peak before preview gain. Use whiteNoise() for centered excitation; legacy noise() is negative-only.",
    ],
    evidence: "probe.harmonics, probe.integrity and timbre.tracks. Unknown pitch is not a failed instrument.",
    tools: ["capabilities", "device", "patches", "lab", "dsl", "probe", "timbre"],
  },
  performance: {
    question: "Do the attacks, sustains and releases support the phrase?",
    actions: [
      "Write the phrase contour first. Contrast held and separated notes with gate duration, attack, timbre and release, not just gain.",
      "For a section, use music.players with independent timing, tuning and placement. Use music.modulate for gestures; gainDb lanes are absolute.",
      "For an independent scoop on one note use bendCents:{from:-200,to:0,ticks:120}; expression:{from:0.5,to:1,ticks:240} swells only that voice. Integrate v.freq into phase when pitch changes.",
      "Compare repeated entrances and releases in context. Keep deliberate unisons and silences.",
    ],
    evidence: "Check per-note early/late spectra, velocity response and attack alignment against the intended articulation.",
    tools: ["probe", "layers", "transients", "audition"],
  },
  drums: {
    question: "How hard is each hit driving the bus?",
    actions: [
      "Probe stock.drum with MIDI pitch 36 and the intended velocity. At full velocity pitchHz is the base; each octave doubles it. The initial sweep can be higher.",
      "Hit amplitude scales by velocity/127. velPitch and velDecay also change pitch and duration. Body, noise and overlapping voices add; there is no automatic peak normalization.",
      "Compare hit, bus and master in mix. Lower track gain or insert stock.gain before saturation if stacked peaks drive the limiter. Check attacks and bass interaction at the same bar.",
    ],
    evidence: "Use help probe, help phase and help transients for JSON examples. Phase renders two track IDs directly; transients reads the mix WAV at a track's scheduled attacks.",
    tools: ["device", "probe", "mix", "phase", "transients", "master"],
  },
  vocals: {
    question: "Where can a voice fit without sacrificing the arrangement?",
    actions: [
      "Run vocalSpace on an instrumental WAV over the verse and hook. Set lowHz/highHz to suit the voice. Compare absolute center level as well as the share of energy in the center.",
      "For vocal masking supply a separate aligned vocalAudio WAV ID at intended mix gain. Without it the result measures occupancy, not intelligibility. Use vocal with audio and bed for sibilance, pitch and masking estimates.",
      "Inspect mix and audibility for the busiest windows. Compare a changed voicing, timing, placement or send before applying broad EQ.",
    ],
    evidence: "Use the same bar range and playback level. vocalSpace timestamps are relative to that selection. Null indicates missing signal or no isolated vocal.",
    tools: ["vocalSpace", "vocal", "mix", "audibility", "contribution", "audition"],
  },
  layering: {
    question: "Which parts add a new line, color, pulse or depth?",
    actions: [
      "Compare register, matching attacks, direction and sustained overlap in layers. Shared code does not prove identical sound.",
      "Check palette against the written roles. For intentional doubling, test blend. For independent voices, try changing register, articulation or rhythm before adding another layer.",
      "Measure the busiest passage and a sparse one. Use contribution to test the master with and without the part.",
    ],
    evidence: "Compare layers.pairs, mix.bandLeaders and contribution.bands. A strong solo signal may be masked in context.",
    tools: ["layers", "palette", "mix", "masking", "contribution"],
  },
  spatial: {
    question: "Can the foreground, room and distant layers be distinguished?",
    actions: [
      "Set direct versus reflected level and arrival time separately. Use stock.reverb erMix for early reflections and decayS for the late field. Test early paths with reflect and an impulse; use a wet return for the tail.",
      "Compare first arrival, C80 early/late balance and center time in probe.impulseResponse. On a mix use contribution.depth and hearing.spatial instead of guessing source distance.",
      "Check return audibility in a sparse gap and under the full mix. Test centered and one-sided impulses for echo placement. Inspect the last decay before accepting a fixed render end. Remove the return node for A/B; bypassing a wet insert may expose dry audio. stock.delay.time accepts milliseconds or divisions such as 1/8, 1/8. or 3/16.",
      "Build intentional stereo image and front-to-back depth: direct sound, early reflections and reverb/delay tails separated in time and level; crisp pan placement, centered sub/bass, and verified mono compatibility.",
      "Compare stereo and mono. High correlation can be intentional; investigate cancellation before increasing width.",
    ],
    evidence: "Return level, residual by frequency, stereo image, mono change, depth separation and tail decay. No fixed stereo target.",
    tools: ["probe", "audibility", "contribution", "translation", "phase"],
  },
  mixing: {
    question: "What competes with the foreground in the same place and time?",
    actions: [
      "Inspect mix over the specific passage. Band leaders show strong taps, not additive shares of the master. Check overlapping tracks with masking.",
      "Compare aMaskedByB against bMaskedByA. For simultaneous risk test register or balance; for forward-only risk test spacing and decay. Listen to the same window when possible.",
      "For speaker breakup, run translation with detailed:true on the same passage. Compare per-channel tones and true peaks with the mono fold-down. Use mix with monoTones:true on that range. Compare the same note across taps and master.mastering.monoTones; confirm candidates with contribution. A playback filter cannot predict hardware distortion.",
      "For a narrow peak compare nearby notes, then adjust excitation or resonance upstream. Check tuning, phase and timing before applying broad EQ.",
      "Recheck after dynamics processing. If the limiter needs extreme input trim, fix upstream gain first. master.mastering reports crest and transient loss, sustained limiting and the premaster/master alignment it measured.",
      "Quality bar: clean frequency separation, disciplined sub/low end, dynamic contrast, headroom, sidechain/masking clarity and a clear stem hierarchy. Gain-stage and fix sources before limiting.",
    ],
    evidence: "Level, overlapping bands, gain staging, signed master changes, transients and translation. Do not equalize to a prescribed spectrum.",
    tools: ["mix", "masking", "phase", "transients", "translation", "contribution", "master"],
  },
  evaluation: {
    question: "What changed at the listener's output, and does it serve the brief?",
    actions: [
      "Read review.findings in order. Inspect the named time windows, the log spectrogram or numeric band timeline, and the waveform envelope.",
      "If audio input is available, audition the passage. Otherwise use measured evidence, mark listening unknown and leave subjective judgments open.",
      "Compare at matched loudness, revise one cause, repeat on the new revision. Record intentional tradeoffs. Verify the final file against delivery limits.",
      "When given a reference, use reference with the two WAV IDs. Treat differences as questions about intent, not an instruction to copy the reference.",
    ],
    evidence: "Technical readiness and a separate creative assessment. A receipt cannot certify taste or listening.",
    tools: ["review", "audition", "compare", "reference", "verify", "status", "deliver"],
  },
  delivery: {
    question: "Is this exact file technically ready, and what remains a listening judgment?",
    actions: [
      "Master only when the mix serves the brief. If the revision changes, preflight and render the whole final master again.",
      "Review the returned WAV ID. Verify the agreed peak ceiling, duration, loudness and ending. Inspect unknown limits, don't silently relax them.",
      "Mastering quality bar: hit the brief's loudness target (LUFS) and loudness range (LRA), obey the true-peak ceiling with margin, keep tonal balance translating across playback systems, and verify the exact delivered WAV.",
      "Use status and deliver with the same ID. Report the file, intentional tradeoffs and whether anyone heard it.",
      "For a compressed copy, run encode on that WAV ID with local FFmpeg (SOUNDLOOP_FFMPEG or PATH). It verifies up to 4 primary attempts plus up to 2 alternate gains after a loudness boost overshoots. Check decoded peaks and the optional loudness target (±0.5 LU).",
      "For editable Soundloop recall use pack. For transfer to another DAW use dawproject with includeStems when audio clips or non-portable device processing matter. Report skipped lanes.",
      "For picture or timeline handoff use film for aligned WAV stems plus cues.json timeline metadata, filenames and content digests.",
    ],
    evidence: "deliver.ready covers the engineering checks only. creative.listening is unknown unless a listener independently confirms it.",
    tools: ["master", "preflight", "bounce", "review", "verify", "status", "deliver", "encode", "dawproject", "film", "pack"],
  },
  film: {
    question: "How should audio hand off to a picture cut or timeline edit?",
    actions: [
      "Run film with explicit tracks for aligned post-fader stems, or omit tracks for the master. Set fps (default 24/1), roles (any non-empty labels; default music) and startTimecode (absolute timeline timecode of sample zero) where picture, timing or roles differ. Drop-frame ; is only valid at fractional 29.97 (30000/1001) or 59.94 (60000/1001).",
      "The ZIP is self-contained: aligned 48 kHz stereo float32 WAV stems named sl-<index>-<sha256>.wav plus cues.json with fps, start/end timecode, sample/frame counts, cues/markers and stems[] carrying original track IDs, roles, timeline placement, filename and verified sha256. Place the WAV files and markers in any editor or timeline using cues.json; no host-specific operations file is included.",
    ],
    evidence: "Check that every stem shares timeline placement and length, file sha256 values match cues.json, and fps/timecode match picture. A compressed encode is a review copy, not a stem substitute.",
    tools: ["film", "encode", "preflight", "review", "deliver"],
  },
  metrics: {
    question: "What do the numbers mean?",
    actions: [
      "dBFS is relative to digital full scale. RMS measures signal energy; dBTP estimates intersample peaks. LUFS approximates perceived loudness with weighting and gating.",
      "A band share is a fraction of spectral power, not perceived loudness. Centroid is the power-weighted center of frequency. A spectral peak need not be the fundamental.",
      "hearing.timbre uses compressed auditory-band excitation. Compare center and spread on the ERB scale; motion measures change of shape rather than gain.",
      "Correlation near +1 means similar channel waveforms, near -1 suggests mono cancellation. Compare mono level and the actual arrangement.",
      "In contribution, fullMinusWithoutDb is signed. Negative means less energy with the part present. A large difference signal can also come from downstream dynamics or phase changes.",
      "Null means insufficient evidence or a zero-power dB ratio. Never treat missing measurements as success.",
      "Every advisory warning cites a rule: metric, comparison, threshold and unit. rules lists them all. A warning asks for a listen; disagree when the music intends it.",
      "Name section intent (lift, contrast, reduction or breakdown, sustain, release) in impact or review.sectionIntents so deliberate quiet or steady sections are judged against their purpose.",
    ],
    evidence: "Inspect the method, units, measurement window and source revision before comparing values.",
    tools: ["inspect", "fingerprint", "contribution", "compare", "rules"],
  },
}

export function guide(topic?: string) {
  if (topic === "samples") topic = "instruments"
  if (topic === undefined) return {
    topics: Object.entries(topics).map(([topic, t]) => ({ topic, question: t.question, tools: t.tools })),
    use: "guide <topic> or guide {topic}. Follow the evidence back to any stage. Set textOnly:true to omit MCP attachments without losing numeric results.",
    capabilities: { text: "Measurements, time windows, rules and next tools", image: "sheet or review PNG",
      audio: "audition, probe and contribution WAV", requiresAI: false },
  }
  if (!Object.hasOwn(topics, topic)) throw recoverable("UNKNOWN_TOPIC", `Choose a guide topic: ${Object.keys(topics).join(", ")}`, {
    entity: { kind: "topic", id: topic }, expected: Object.keys(topics),
    suggestions: [closest(topic, Object.keys(topics)) ? `Use guide ${closest(topic, Object.keys(topics))}.` : "Run guide with no topic."] })
  return { topic, ...topics[topic as keyof typeof topics] }
}
