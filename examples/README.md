# Examples

- [drop.js](drop.js) and [house.js](house.js) are scores. Start a project with
  `soundloop new examples/drop.js`, or export MIDI from it with
  `soundloop midi <session>`.
- [mix.js](mix.js) is kept as a record of a scripted mix. It calls
  `snapshot`, `bounce`, `restore` and `sameMix` functions that only the
  legacy demo host provided, so the native app does not run it. Use
  `snapshot`, `edit`, `mix`, `master` and `restore` for the same
  workflow.
