# Sound design

Choose the source of each sound first, then inspect parameters, snapshot the
patch, vary exactly one control, and compare level-matched previews.

## Inputs

- Target device or track ID (from the score or `device {}` catalog).
- The musical intent to serve (for example "darker drop bass"), not a
  parameter number, and what external material the brief authorizes.

## Tool calls

1. Start from `capabilities`, `guide design`, `guide instruments`, `lab`,
   `patches`/`patch` and `device {type}`. For realistic acoustic instruments
   prefer recordings when allowed: check the licence and ask before large
   downloads; `guide acoustic` has details. Use `dsl` for synths, textures,
   effects and special colours, or when recordings are not allowed; offer the
   user the choice and never ship an untouched default preset.
2. Built-in `patches` are reading references for synthesis techniques, not
   defaults to drop in. Use stock FX (`stock.eq`, `stock.compressor`,
   `stock.saturation`, `stock.reverb`, `stock.delay`, ...) for mix and master.
   Generated SFZ presets (`stock.keys`, `stock.kit`, `stock.strings`,
   `stock.winds`, `stock.brass`) and inline SFZ using only `gen/` samples are
   placeholders built from procedural samples, not recordings; an SFZ that
   references project or imported sample IDs or hashes is authored. Use
   generated SFZ only when the brief asks or a sound is not needed. Presence
   is availability, not tested quality: probe register and velocity before
   claiming how a sound behaves.
3. External samples, SFZ packs or assets, plugins, downloads and scans need
   authorization from the brief or user; never scan, install, download or
   request outside setup unrequested. Report a gap instead. When authorized,
   CLAP and VST3 need their native hosts; VST3 without its host and all LV2
   entries are discovery-only. `lab.plugins.installed` reports only hosts in
   `$SOUNDLOOP_HOME/plugins-build/`, not hosts next to the executable;
   `plugins.scan` uses hosts next to the executable first. `inventoryState`
   distinguishes unscanned, invalid and scanned inventories,
   `inventoryEntries` is the current inventory count and `supportedEntries`
   counts digest-verified candidates; confirm playback with `probe`, and use
   `freeze`/`thaw` for exact recall. `packages` searches only
   `SOUNDLOOP_REGISTRY`, not installed assets.
4. `device {type}` gives parameter names, units, ranges, defaults, automation
   (`auto: true | "step"`), kind, channels, latency/tail and meters. Never
   guess parameter names or bind automation to display names. `auto: "step"`
   requires step curves; accept physical units only where `device {type}`
   supplies them. Unsupported LFO or envelope routing needs an `automation`
   lane or an `UNSUPPORTED` report naming the gap.
5. Custom DSP uses `dsl` (compile-check) with `patches`/`patch` as reading
   references. A stereo voice returns `[left,right]`; declare `tables` and use
   `readTable`/`readTable2D` for wavetable DSP. `generate` creates original
   one-shots, wavetables and impulse responses. Save and reuse device designs
   with `preset.save`/`preset.list`/`preset.apply`.
6. `stock.multisampler` takes exactly one of `preset`, inline `sfz`, locked
   `pack` or SFZ `asset` outside `params`. Inline SFZ accepts generated names
   or imported sample IDs and hashes; local `import` resolves relative WAV or
   FLAC files inside the SFZ folder; MCP `sfz.import` takes mapping text, never
   paths; `#include` is unsupported. Check warnings before arranging. Examples:

   ```json
   {"id":"kit","type":"stock.multisampler","preset":"stock.kit","params":{}}
   ```

   ```json
   {"id":"keys-inline","type":"stock.multisampler","params":{},"sfz":"<region> sample=gen/key_60_mid.wav lokey=0 hikey=127 pitch_keycenter=60 ampeg_release=0.25"}
   ```
7. Save the revision with `snapshot` so you can `restore` it by name. Load a
   different patch via `script`/`edit` against one base revision, leaving
   automation lanes intact unless intentionally changed. Vary one control:
   render a one-shot or short range twice with `bounce` (same revision pair,
   `fromFrame`/`untilFrame` or `maxSeconds`), solo and in context, then
   level-match with `compare`. Keep insert chains and bus sends intact; test
   sidechain routing with `key: {track, tap}` on the device. `edit`/`script`
   support `kind:"bus"`.

## Building from primitives

- To move pitch inside one voice, set the note's `bendCents` to
  `{from:-200,to:0,ticks:120}` or another ramp. `v.freq` follows the ramp;
  accumulate phase per sample. `expression` takes the same shape with bounds
  0…1 and already scales the output. Neither moves another note's release.
  Fixed numeric arrays in `state`, such as `{phase:[0,0,0]}`, hold oscillator
  or mode banks (`s.phase[i]`) inside one voice or effect, with one bank per
  voice or effect instance; they do not add voices or polyphony.
- Use `whiteNoise()` for centered excitation. `noise()` is a negative-only
  legacy stream. Both are white (about 75% of energy above 6 kHz at 48 kHz):
  low-pass noise beds unless the brief wants bright air. `guide synthesis`,
  `guide performance` and `guide resonance` cover modeling and measurement;
  `lab` lists the modeling primitives and `probe` tests a source or chain.
  Check `integrity`, tail length and headroom before attaching devices.
- Use `music.players` for multiple performers (connect cents to
  `tune(v.freq,p.cents)`) and `music.modulate` for linear automation. Inspect
  `review.layers` in preflight and compare `contribution` with `node` or
  `effect` on the same bars, listening where possible.

## Stopping conditions

- One varied control produces the intended change, level-matched previews
  agree → done.
- Absent parameter, unsupported format or absent asset → identify the
  affected device; report the gap, no silent replacement, no half-committed
  edit, no unrequested install or scan.
- Both variants fit the brief and differ in taste → preserve both for
  audition.

## Outputs

- Chosen instrument or device, which `dsl` voice was authored or adapted or
  which recordings were used (with licence), and whether any preset was a
  brief-requested placeholder or authorized external; availability vs
  probed/tested behavior stated plainly.
- Changed parameter ID with old → new value and unit.
- Solo and in-context previews, loudness-matched, same revision pair.
- Measurement deltas (level, tone bands, timing) between the two variants.
- Snapshot name to restore the previous revision.
