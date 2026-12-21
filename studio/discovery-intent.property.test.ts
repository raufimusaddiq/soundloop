import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { listPatches, matchesInstrument } from "./dsp/patches.ts"

const names = (query?: string) => listPatches(query).map((p) => p.name).sort()
const LIBRARY = [
  "808", "bitcrush", "blown_flute", "bowed_string", "clap", "fm_ep", "formant_vox",
  "gated_reverb", "granular_texture", "ks_pluck", "metallic_hat", "morph_wavetable",
  "noise_riser", "nylon_guitar", "organ", "plucked_bell", "pwm_brass", "reese",
  "reverse_swell", "rhodes_tine", "shimmer_pad", "steel_marimba", "sub_harm",
  "supersaw_pad", "tape_wobble", "wavefold_bass",
]

describe("patch discovery intent", () => {
  exampleTest("no query keeps the complete stable list", () => {
    expect(listPatches().map((p) => p.name)).toEqual(LIBRARY)
    expect(listPatches("").map((p) => p.name)).toEqual(LIBRARY)
  })

  exampleTest("exact name and metadata searches still work", () => {
    expect(names("bowed_string")).toEqual(["bowed_string"])
    expect(names("chamber music")).toEqual(["bowed_string"])
    expect(names("neo-soul")).toEqual(["fm_ep", "rhodes_tine"])
    expect(names("acid techno")).toEqual(["wavefold_bass"])
  })

  exampleTest("instrument synonyms find the modeled families", () => {
    expect(names("violin")).toEqual(["bowed_string"])
    expect(names("cello")).toEqual(["bowed_string"])
    expect(names("woodwinds")).toEqual(["blown_flute"])
    expect(names("horn")).toEqual(["pwm_brass"])
    expect(names("french horn")).toEqual(["pwm_brass"])
    expect(names("warm cello melody")).toEqual(["bowed_string"])
    for (const q of ["orchestra", "orchestral", "classical", "symphonic", "symphony"]) {
      expect(names(q)).toEqual(["blown_flute", "bowed_string", "pwm_brass"])
    }
  })

  exampleTest("intent searches do not drag in unrelated patches", () => {
    expect(names("violin")).not.toContain("nylon_guitar")
    expect(names("violin")).not.toContain("ks_pluck")
    expect(names("woodwinds")).not.toContain("pwm_brass")
    expect(names("horn")).not.toContain("blown_flute")
    for (const q of ["orchestra", "classical", "symphonic"]) {
      const found = names(q)
      for (const unrelated of ["808", "clap", "supersaw_pad", "nylon_guitar", "fm_ep", "formant_vox"]) {
        expect(found).not.toContain(unrelated)
      }
    }
  })

  exampleTest("matchesInstrument is reusable for preset summaries and boundary-safe", () => {
    expect(matchesInstrument("violin", "Solo Cello")).toBe(true)
    expect(matchesInstrument("cello", "Bowed Strings")).toBe(true)
    expect(matchesInstrument("woodwinds", "Concert Flute")).toBe(true)
    expect(matchesInstrument("horn", "French Horn Section")).toBe(true)
    expect(matchesInstrument("orchestra", "Chamber Strings")).toBe(true)
    expect(matchesInstrument("classical", "Symphonic Woodwind Ensemble")).toBe(true)
    expect(matchesInstrument("violin", "Nylon-string guitar")).toBe(false)
    expect(matchesInstrument("woodwinds", "Analog Brass Synth")).toBe(false)
    expect(matchesInstrument("horn", "Shorn pad")).toBe(false)
    expect(matchesInstrument("orchestra", "808 sub bass")).toBe(false)
    expect(matchesInstrument("classical", "Synthwave pad")).toBe(false)
    expect(matchesInstrument("cello", "Clap burst")).toBe(false)
    expect(matchesInstrument("warm", "Warm bowed strings")).toBe(false)
  })
})
