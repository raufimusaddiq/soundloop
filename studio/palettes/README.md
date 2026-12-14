# Genre sound palettes

Ten starting palettes for Soundloop, one per genre:
`trap`, `house`, `lofi`, `ambient`, `dnb`, `synthwave`, `afrobeats`, `drill`, `techno`, `pop-ballad`.

Each `studio/palettes/<genre>.js` is a **PsychoScript program** in the same style as
`studio/drop.js` / `studio/house.js`: plain JS helpers followed by `return { ... }`.
Load it with the normal score script runner (`compose.script`) or copy the shape into a score.
No `export`, no JSON file, no imports.

## Shape

```js
{
  genre: "trap",
  bpm: [130, 150],
  feel: "one sentence arrangement/feel cue",
  identity: ["identity sounds the genre must have", ...],
  avoid: ["clichés/traps that make it sound generic", ...],
  roles: {
    drums:   Role,
    bass:    Role,
    keys:    Role,
    lead:    Role,
    texture: Role,
    bus:     Role,
  }
}
```

Every `Role` is `{ summary, default: Variant, signatures: Variant[] }`.
`signatures` has 1–3 substantial alternatives per role. Pick one variant (default or signature)
per role, then **change at least 3 parameters** (or swap one device) to make it yours.

`Variant`:

```js
{
  name: "half-time-808-kit",
  description: "what it sounds like and when to use it",
  devices: [
    { id: "trap-kick", type: "stock.drum", params: { ... } },
    { id: "trap-808", type: "dsl", patch: "808", params: { ... } },
  ],
  chains: [
    { id: "trap-kick-chain", order: ["trap-kick"] },
    { id: "trap-bass-chain", order: ["trap-808", "trap-808-sat"] },
  ],
}
```

- **Stock devices** use the exact names/ranges from `bun studio/cli.ts device '{type}'`.
  Every param in a palette is validated against `studio/mixer.ts` (`describe`/`resolveParams`).
- **DSL devices** use `type: "dsl"`, `patch: "<name>"` (a file in `studio/dsp/patches/<name>.js`),
  and numeric params from that patch's `params` block. To put one in a score, resolve the patch
  source: `{ id, type: "dsl", source: <contents of studio/dsp/patches/<patch>.js>, params }`
  (the score DSL wiring is being added by another workstream; see `studio/examples/<genre>.dsl.js`).
- **Chains** list device ids in signal order (instrument first, then effects). A chain contains
  at most one instrument. Every device in a variant belongs to some chain.
  `bus` role chains are intended for master/premaster/bus nodes; `texture` chains are returns/FX.
- Variant/device names are unique per palette so examples can copy them directly.

## How to use (taste workflow)

1. Run `bun studio/cli.ts describe` and `bun studio/cli.ts device '{type}'` before editing.
2. Read the palette's `identity`/`avoid` and choose a variant for each role. Prefer `signatures`
   when the default feels too expected.
3. Copy chosen devices/chains into your score, then change ≥3 params in the signature sound and
   at least one param in two other roles so it is no longer a preset.
4. Write music that fits the genre's `feel`: voicings/voice-leading, humanization seeds and
   swing style, 4-bar section contrast, one transition per boundary. See
   `skills/soundloop/references/taste-and-sound-identity.md`.
5. Use ops `palette`, `timbre`, `critique`, `mix` (when available) and `inspect`/`compare`
   before delivery; keep an A/B pair if two directions work.

## Genre quick table

| Genre | BPM | Identity sounds | Palette highlights |
|---|---|---|---|
| trap | 130–150 | 808 pitch-drop + saturation, crisp metallic hat rolls, sparse dark bells | `808`, `sub_harm`, `plucked_bell`, `rhodes_tine`, `formant_vox`, `metallic_hat` |
| house | 120–126 | offbeat kick/hat, short-decay organ/sub bass, plucky stab through chorus | `organ`, `rhodes_tine`, `formant_vox`, `clap`, `clap`/`chorus` chains |
| lofi | 74–88 | dusty low-passed boom-bap, detuned FM/Rhodes through tape wow + bitcrush | `rhodes_tine`, `fm_ep`, `ks_pluck`, `sub_harm`, `tape`, `bitcrusher` |
| ambient | 60–82 | slow supersaw/shimmer pad, grainy texture, long plate + shimmer delay | `shimmer_pad`, `supersaw_pad`, `granular_texture`, `reverse_swell`, `noise_riser` |
| dnb | 172–176 | sharp two-step breaks, moving-comb reese + sub, metallic hats/rave stabs | `reese`, `wavefold_bass`, `metallic_hat`, `clap`, `organ`, `formant_vox` |
| synthwave | 96–112 | gated-reverb snare, PWM brass, detuned lead, analog saw bass, neon delay | `pwm_brass`, `gated_reverb`, `rhodes_tine`, `steel_marimba`, `reverse_swell` |
| afrobeats | 96–110 | syncopated 3-2 kick/toms, marimba/steel pan hook, warm gliding sub, shaker | `steel_marimba`, `ks_pluck`, `organ`, `sub_harm`, `noise_riser` |
| drill | 138–146 | sliding/driving 808, dark minor strings/bells, sparse skittering hats | `808`, `sub_harm`, `wavefold_bass`, `organ`, `formant_vox`, `plucked_bell` |
| techno | 128–140 | relentless 4/4, acid/rolling resonant bass, metallic percussion, dub stabs | `organ`, `metallic_hat`, `sub_harm`, `noise_riser`, `reverse_swell` |
| pop-ballad | 70–84 | felt piano/Rhodes + strings, gentle sub, soft kit, emotional topline | `rhodes_tine`, `formant_vox`, `shimmer_pad`, `plucked_bell`, `reverse_swell` |
