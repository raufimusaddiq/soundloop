---
name: soundloop
description: Agent-native audio workstation playbooks. Use when working in this repo to compose, edit, render, analyze, mix, master or deliver a Soundloop music project — project setup, genre briefs, sound design, mixing, mastering and handoff.
---

# Soundloop

A persistent, editable music project: the agent composes, renders, critiques,
revises and hands it to a producer. The agent supplies the musical reasoning;
the Bun host owns project history, jobs and measurements. CLI and MCP share
the same operations. PsychoScript scripts see only bounded project operations
and asset IDs — no shell, no plugin loading.

## Facts first

- Capabilities: run `bun run soundloop describe` (machine-readable): `tools`
  (operation names + input schemas), `music` (helper signatures and return
  shapes) and `local` CLI-only commands. Call `schema` for the exact score and
  `script` return JSON Schema; unknown fields are rejected. `device {}` lists
  stock device types, params and summaries; unknown types error with
  `UNKNOWN_DEVICE`. Never guess names.
- Checks: `bun run typecheck` and `bun test`. To skip even SVG generation,
  exclude `studio/visual.test.ts`. Never bounce or monitor without a request.
- Musical time: bars start at 1; ranges exclude the end. Integer ticks, 960
  per quarter note; a note's `at` is relative to its pattern. The current
  score supports constant tempo and 4/4.
- Revisions: edits validate against a base revision, commit atomically.
  Snapshot A before editing, name B after; restore creates a new revision.
  A stale base returns `STALE_REVISION`. Diffs show by ID, e.g.
  `drop-bass/answer: +240 ticks`.
- Measurements: keep project facts, measured features and estimates separate;
  `unknown` is never a pass.

## Working loop

1. Inspect before editing: head revision, inventory, previous renders.
2. One decision per change set: stage all edits against the same base,
   commit once. Stale or failed edits leave the project untouched.
3. Default evidence: one baseline plus two candidate previews per decision.
   Stop sooner when the requested check passes.
4. Current CLI and MCP operations wait for completion. Verify the artifact ID
   before using a result. Never promote a partial render.
5. Missing capability: report the gap (IDs and versions) instead of silently
   substituting.
6. Two options that meet the technical brief but differ in taste: preserve
   both for audition rather than optimizing a proxy indefinitely.

## Playbooks

Read only the relevant reference:

| Task | Reference |
|---|---|
| Start a project, set tempo, draft a motif | references/start-and-compose.md |
| Map a genre brief or reference to a section plan | references/genre-and-arrangement.md |
| Inspect, snapshot and vary a patch | references/sound-design.md |
| Check routing, kick/bass timing, gain, mono, masking | references/mix.md |
| Master, verify targets on the export, deliver | references/master-and-deliver.md |
| Give the track taste, a signature sound and voice-leading | references/taste-and-sound-identity.md |

Acceptance bar: a fresh text-only agent with the brief, `describe` output and
local assets delivers A/B audio, describes the edit and restores either
version without reading source code or consulting an external model. The A/B
must differ by deliberate musical choices, not just parameter noise: see
references/taste-and-sound-identity.md.
