# Sound design

Choose the source of each sound first, then inspect parameters, snapshot the
patch, vary exactly one control, and compare level-matched previews.

## Inputs

- Target device or track ID (from the score or `device {}` catalog).
- The musical intent to serve (for example "darker drop bass"), not a
  parameter number, and what external material the brief authorizes.

## Tool calls

Use `sounds` for procedural one-shots. A query such as `finger snap`
returns preset IDs. Use one in `generate` with `kind:"oneshot"` and
`sound:"finger_snap"` in place of script source. Keep the seed with the
sound choice, check `meta.frames` for the tail and use the returned asset
on `stock.sampler`. For playable instruments inspect `device stock.physical`.

1. Start from `capabilities`, `guide design`, `guide instruments`, `lab`,
   `patches`/`patch` and `device {type}`. For realistic acoustic instruments
   prefer recordings when allowed; `guide acoustic` has details. Use `dsl` for synths, textures,
   effects and special colours, or when recordings are not allowed; offer the
   user the choice once when the brief leaves it open and never ship an
   untouched default preset. If the brief already asks for synthesis with no
   external assets, proceed without asking again at every instrument. A
   `capabilities` suggestion is a measured candidate, not a tested device:
   distinguish recorded, modeled and stock-placeholder options and test the
   chosen one with `probe`.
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
   CLAP and VST3 need their native hosts (resolved beside the executable and
   in the home build directory); VST3 without its host and all LV2 entries are
   discovery-only. `lab` and `capabilities` readiness summaries describe the
   same scanned inventory as `plugins.list` and `plugins.describe`; an
   invalid or missing read is not a first scan. `inventoryState` distinguishes
   unscanned, invalid and scanned inventories, `inventoryEntries` is the
   current inventory count and `supportedEntries` counts digest-verified
   candidates. If a scan is authorized, inspect `plugins.list` and
   `plugins.describe`, then `probe` the chosen device; do not rescan
   unnecessarily, declare a device missing from an empty summary, or ask the
   user to change setup. Use `freeze`/`thaw` for exact recall. `packages`
   searches only `SOUNDLOOP_REGISTRY`, not installed assets.
4. `device {type}` gives parameter names, units, ranges, defaults, automation
   (`auto: true | "step"`), kind, channels, latency/tail and meters. Never
   guess parameter names or bind automation to display names. `auto: "step"`
   requires step curves; accept physical units only where `device {type}`
   supplies them. Unsupported LFO or envelope routing needs an `automation`
   lane or an `UNSUPPORTED` report naming the gap.
5. Custom DSP uses `dsl` (compile-check) with `patches`/`patch` as reading
   references. A stereo voice returns `[left,right]`; declare `tables` and use
   `readTable`/`readTable2D` for wavetable DSP. `generate` creates original
   one-shots, wavetables and impulse responses; generator scripts must return a
   bounded sample array (legacy `function voice`/`function process` bodies
   must move to a rendered track and adopt the WAV, while `dsl` alone only
   checks a definition). Save and reuse device designs with
   `preset.save`/`preset.list`/`preset.apply`.
6. `stock.multisampler` takes exactly one of `preset`, inline `sfz`, locked
   `pack` or SFZ `asset` outside `params`. Inline SFZ accepts generated names
   or imported sample IDs and hashes; local `import` resolves relative WAV or
   FLAC files inside the SFZ folder; MCP `sfz.import` takes mapping text, never
   paths; `#include` is unsupported. Clips and multisampler paths accept
   mono/stereo WAV/FLAC; check legacy multichannel FLAC early, choose an
   explicit channel mapping, preserve originals and verify an audible-length
   excerpt. Check warnings before arranging. Examples:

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
   sidechain routing with `key: {track, tap}` on the device. Named patch
   chains resolve to the same canonical source and stimulus as inline source;
   for an effect-only chain confirm `stimulus:"impulse"` and inspect the
   impulse response, and test program-dependent effects with an explicit
   instrument or rendered passage. `probe` with `track` keeps the track's
   chain, including sidechain keys and implicit instruments; verify diagnostics
   before concluding a device or key is missing. `edit`/`script` support
   `kind:"bus"`.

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
  A rendered probe measures stimulus response; it is not a listening judgment.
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
  which recordings were used, and whether any preset was a
  brief-requested placeholder or authorized external; availability vs
  probed/tested behavior stated plainly.
- Changed parameter ID with old → new value and unit; whether the candidate
  was recorded, modeled or a stock placeholder, and availability versus
  probed/tested behavior. Mark audio nobody consumed as `unlistened`.
- Solo and in-context previews, loudness-matched, same revision pair.
- Measurement deltas (level, tone bands, timing) between the two variants.
- Snapshot name to restore the previous revision.
