# Subtractive review

Use this when a foreground part may be crowding a passage and the brief
authorizes a preview. Test the omission before writing another layer.
A sustained solo and a repeated hook can both be deliberate.

## Pick the passage

1. Identify the foreground, its answers and the tracks that must remain.
   Pass the same `phrasing` object (explicit roles and range) to
   `preflight`, `critique` and `review` on each call. Look for a long
   `C`/`A`/`+` run in `context.barMap`, overlapping tracks in
   `simultaneous`, or the loudest written rest in `review.phraseAudio`.
2. Choose 2–4 bars `[fromBar, untilBar)` around that point, no longer than
   12 seconds. Include the preceding phrase in the render so its releases
   and reverb feed the comparison. Start at frame zero for exact context.
3. Prefer a disposable copy: `pack` the session, resolve its artifact ID
   with `soundloop artifact-path SID ID --raw`, then `soundloop unpack PATH`.
   Use the **new** session ID and head revision below. Check plugin availability
   and determinism. Skip a track-level test if a target also holds a part
   that must stay. A whole-track mute affects every clip, key and send.

## Compare one change

The example auditions bars 2 and 3 and renders from the beginning. Substitute
your IDs, revision, unique snapshot name and fresh request IDs. Set `END`
to the integer `assessment.end` returned by the first preflight. This uses
the score’s tempo and meter maps.

```sh
soundloop snapshot '{"session":"SID","name":"before-removal"}'
soundloop preflight '{"session":"SID","revision":"REV","phrasing":{"foreground":["lead"],"answers":["reply"],"accompaniment":["bow"],"atmosphere":["air"],"anchors":["kick"],"fromBar":2,"untilBar":4},"source":"return {end:music.tickToFrame(music.barTick(4,score),score)}"}'
soundloop bounce '{"session":"SID","revision":"REV","fromFrame":0,"untilFrame":END}'
```

Substitute the real roles; use the same `phrasing` object on `preflight`,
`critique` and `review`. Keep the bounce ID `FULL_A`. Copy
[subtract.js](subtract.js) into a temporary directory and set `ids` to the
combined foreground and answer tracks, `keep` to the approved anchors. To
test a single player instead, change only `ids`. The script changes the
selected tracks' mute state. It leaves the written notes, held durations and
repeated clips intact. Make sure each target is not frozen and not already
muted; the script rejects protected, unknown, duplicate or frozen targets.

```sh
soundloop script ./subtract.js '{"session":"SID","base":"REV","requestId":"remove-1"}'
soundloop preflight '{"session":"SID","revision":"MUTE_REV","phrasing":{"foreground":["lead"],"answers":["reply"],"accompaniment":["bow"],"atmosphere":["air"],"anchors":["kick"],"fromBar":2,"untilBar":4}}'
soundloop bounce '{"session":"SID","revision":"MUTE_REV","fromFrame":0,"untilFrame":END}'
```

Keep the second bounce ID `FULL_B`. Restore the sandbox as soon as the
second render completes, including after a failed preview. Only restore if
the current head is still `MUTE_REV`. On `STALE_REVISION` or `CONFLICT`,
inspect `diff`, stop and preserve the newer edit; never retry a restore with
another writer's head as the base. If a timeout leaves the exact authorized
request available, resend it unchanged (same session, base, request ID and
payload) and read head again; the replayed result may no longer be head.
`snapshot` can replace an existing name, so keep unique names.

```sh
soundloop restore '{"session":"SID","base":"MUTE_REV","requestId":"restore-1","name":"before-removal"}'
soundloop diff '{"session":"SID","before":"REV","after":"RESTORED_REV"}'
```

Verify `changes: []`. Extract the same bars from both revisions and compare
the returned **clip** IDs. `compare` matches integrated loudness for its
analysis. The audition files themselves can differ in loudness. Check each
`gainDb` and use equal listening levels.

```sh
soundloop audition '{"session":"SID","revision":"REV","audio":"FULL_A","fromBar":2,"untilBar":4}'
soundloop audition '{"session":"SID","revision":"MUTE_REV","audio":"FULL_B","fromBar":2,"untilBar":4}'
soundloop compare '{"session":"SID","a":"CLIP_A","b":"CLIP_B","summaryOnly":true}'
```

## Ask an audio-capable critic

MCP `audition` attaches audio by default. For a local client, append
`--stdout` to each audition command and redirect the WAV to a separate
file. Keep audio local unless sharing is authorized. The request under
`review.phraseAudio.audition` selects a passage from an aligned master
when one fits. Use its `arguments` to call `audition`.

Supply the actual pair in shuffled order at matched loudness. Ask for
observations before disclosing the removed parts:

> Identify the hook and the pulse in each clip. Give a timestamp where
> a reply supports or interrupts the hook. What carries the gap? Is the
> next entrance clearer, weaker or unchanged? Name the clip you would
> keep and one uncertainty. Say “unlistened” if you cannot consume both.

Record the WAV IDs, bars and the time-specific evidence. If the client has
only JSON, keep listening `unknown` and report `unlistened`. A change in RMS,
masking or stereo width does not prove better phrasing. For one isolated
source, `contribution` can measure a full-minus-omitted residual over up to
eight seconds; a shared effect return can still be fed by other parts. Check
that the compared bounces share the same revision and score origin; if an edit
changed the score, earlier phrase measurements are `unknown`. Keep the final
choice separate from the disposable test.
