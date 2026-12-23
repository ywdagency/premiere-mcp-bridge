# Recipes

Replace the sample IDs and ticks with values you have just read. Contents: [pauses](#remove-pauses) · [words](#cut-by-words) · [subtitles](#subtitles-from-speech) · [sync](#sync-by-sound) · [clip address](#the-address-of-a-clip) · [zoom](#zoom-or-move-the-picture) · [speed](#change-clip-speed) · [same look](#same-look-on-several-clips) · [sound fades](#sound-fades) · [assembly](#assemble-from-a-script) · [missing media](#missing-media) · [export](#export-and-check).

## The address of a clip

Tools that change one clip take its place and what you saw there. From a row of `get_sequence_clips`: `locator` gives `trackType`, `trackIndex`, `clipIndex`; `expectedProjectItemId` is `projectItemId`; `expectedStartTicks` and `expectedEndTicks` are `timelineStart.ticks` and `timelineEnd.ticks`. `move_clip` and `trim_clip` also take `expectedInTicks` and `expectedOutTicks` from `sourceIn.ticks` and `sourceOut.ticks`. `CLIP_CHANGED` means the timeline moved on: read it again.

## Remove pauses

1. Measure the track with the voice. It must belong to the active sequence.

```json
{"tool": "premiere_find_silence", "arguments": {"projectId": "P", "sequenceId": "S", "trackIndex": 0, "minSilenceMs": 500, "paddingMs": 100}}
```

2. Check the result before cutting. If `total` is 0 or the pauses cover most of the track, set `thresholdDb` between `quietLevelDb` and `loudLevelDb` and measure again. Tell the person about `skippedClips`. Complete the pages while `nextOffset` is not null.
3. Cut at most 10 ranges per call, the last ones first. Within a call, list them in time order.

```json
{"tool": "premiere_cut_ranges", "arguments": {"projectId": "P", "sequenceId": "S", "operationId": "3f0c2a1e-5b7d-4c8e-9a10-1b2c3d4e5f60", "closeGaps": true, "ranges": [{"startTicks": "2540160000000", "endTicks": "2794176000000"}]}}
```

Cutting refuses tracks with transitions, clips with changed speed and, when closing gaps, caption tracks. Say which one blocks it. Markers stay where they were.

## Cut by words

1. Read the words. If clips are listed in `clipsWithoutWords`, they need a transcript first: `transcribe_clip` with the source item and language, then `api_get_job`. If it reports `LANGUAGE_PACK_MISSING`, the person installs the language in Premiere.

```json
{"tool": "premiere_get_sequence_transcript", "arguments": {"projectId": "P", "sequenceId": "S", "trackType": "audio", "trackIndex": 0, "granularity": "words", "limit": 100}}
```

2. Cut by `wordIndex`. `expectedText` is the words joined by single spaces. The pause after the last word goes too.

```json
{"tool": "premiere_cut_words", "arguments": {"projectId": "P", "sequenceId": "S", "operationId": "8d4e6f70-1a2b-4c3d-8e5f-607182930a4b", "trackType": "audio", "trackIndex": 0, "closeGaps": true, "words": [{"fromWord": 12, "toWord": 14, "expectedText": "um you know"}]}}
```

3. Read the transcript again before the next call. Between calls, work from the end of the timeline to the start.

Transcripts can miss filler words and repeats. If the person asked to remove retakes, list the ones you found and name any place where the text does not make the choice clear.

## Subtitles from speech

Needs Premiere 27, a `.mogrt` template inside the project folder and a video track that is empty from the first subtitle on. Finish cutting first: subtitles do not follow later cuts.

1. Preview with `get_sequence_transcript` and `granularity: "captions"`. Fix the length with `maxWords` and `maxChars`.
2. Place them. Animation comes from the template.

```json
{"tool": "premiere_add_transcript_captions", "arguments": {"projectId": "P", "sequenceId": "S", "operationId": "c1d2e3f4-a5b6-4789-8abc-def012345678", "trackType": "audio", "trackIndex": 0, "path": "titles/subtitle.mogrt", "videoTrackIndex": 3, "maxWords": 4}}
```

3. While `nextCaption` is not null, repeat with `firstCaption` set to it and a new `operationId`.

Recognition makes mistakes in names and terms: correct them with `set_graphic_text`. For text the person supplies, use `add_captions` with your own rows.

## Sync by sound

Both clips sit on audio tracks of the active sequence. The reference stays in place.

```json
{"tool": "premiere_find_audio_offset", "arguments": {"projectId": "P", "sequenceId": "S", "referenceTrackIndex": 0, "referenceClipIndex": 0, "trackIndex": 1, "clipIndex": 0}}
```

If `reliable` is false, stop and say the sound does not match well enough. Otherwise move the clip to `newStartTicks` with `move_clip`, and any linked picture by the same difference. `move_clip` refuses to overlap another clip. A long recording can drift: compare a second clip near the end if it matters.

## Zoom or move the picture

Read `list_clip_effects` for the clip first and use its current values and units. `offsetTicks` counts from the start of the clip on the timeline.

```json
{"tool": "premiere_animate_clip", "arguments": {"projectId": "P", "sequenceId": "S", "operationId": "0a1b2c3d-4e5f-4a6b-9c7d-8e9fa0b1c2d3", "trackType": "video", "trackIndex": 0, "clipIndex": 2, "expectedProjectItemId": "I", "expectedStartTicks": "0", "expectedEndTicks": "1270080000000", "easing": "ease", "animations": [{"property": "scale", "keyframes": [{"offsetTicks": "0", "value": 100}, {"offsetTicks": "508032000000", "value": 115}]}]}}
```

Animate one clip, then ask the person to look at the timing before doing many: the time base is not confirmed for every Premiere version. If the movement is shifted, use `timeBase` `clip` or `sequence` with `replace: true`.

## Change clip speed

Needs Premiere 27.1. List the picture and its linked sound together. `speed` is a multiplier: `"2"` is twice as fast, `"0.5"` is half speed.

```json
{"tool": "premiere_set_clip_speed", "arguments": {"projectId": "P", "sequenceId": "S", "operationId": "3b4c5d6e-7f80-4912-a3b4-c5d6e7f8091a", "speed": "2", "maintainPitch": true, "clips": [{"trackType": "video", "trackIndex": 0, "clipIndex": 1, "expectedProjectItemId": "I", "expectedStartTicks": "0", "expectedEndTicks": "2540160000000"}, {"trackType": "audio", "trackIndex": 0, "clipIndex": 1, "expectedProjectItemId": "I", "expectedStartTicks": "0", "expectedEndTicks": "2540160000000"}]}}
```

A faster clip leaves a gap unless `ripple` is true. A slower one needs room or `ripple`; `NO_ROOM` means the next clip is in the way. Ripple can move clips on other tracks, so read the sequence back. If `lengthAsRequested` is false, tell the person the real length.

## Same look on several clips

Set up one clip, then copy it to up to 10 others per call. `what`: `effects` for added effects, `motion` for position, scale and opacity, `all` for both.

```json
{"tool": "premiere_copy_effects", "arguments": {"projectId": "P", "sequenceId": "S", "operationId": "5e6f7081-92a3-4b4c-8d5e-6f708192a3b4", "trackType": "video", "trackIndex": 0, "clipIndex": 0, "expectedProjectItemId": "I", "expectedStartTicks": "0", "expectedEndTicks": "254016000000", "what": "effects", "targets": [{"trackType": "video", "trackIndex": 0, "clipIndex": 1, "expectedProjectItemId": "J", "expectedStartTicks": "254016000000", "expectedEndTicks": "508032000000"}]}}
```

Report `skippedEffects`, `skippedParameters` and `unconfirmedParameters`. Curves and masks must be copied by hand. A repeated call adds the effects a second time.

## Sound fades

```json
{"tool": "premiere_fade_audio", "arguments": {"projectId": "P", "sequenceId": "S", "operationId": "7a8b9cad-be0f-4123-a456-789abcdef012", "fadeInTicks": "127008000000", "fadeOutTicks": "254016000000", "clips": [{"trackType": "audio", "trackIndex": 1, "clipIndex": 0, "expectedProjectItemId": "M", "expectedStartTicks": "0", "expectedEndTicks": "7620480000000"}]}}
```

Clips that already have volume keyframes are refused. Do not remove those keyframes unless the person agrees.

## Assemble from a script

1. Read the script and the item list (`get_project_items`). Find each line in the transcripts (`get_clip_transcript`, `granularity: "words"`).
2. If a line has several takes and the person gave no rule, show the options instead of choosing silently.
3. `add_clip` uses the item's own In and Out. For exact parts, make a `create_subclip` for each line, then place them one after another with `mode: "overwrite"`, each at the end of the previous one.
4. Read the sequence back and compare its transcript with the script. Report lines you did not find.

## Missing media

`list_offline_media` gives the missing items with `candidates`: files of the same name in the project folder. Same name does not mean same recording. Show the pair to the person, then `relink_media`. If there is no candidate, ask for the file to be copied into the project folder.

## Export and check

1. `export_sequence` needs an `.epr` preset inside the project folder and a new output name. It never overwrites.
2. Poll `api_get_job` with the returned `jobId`. An accepted job is not a finished file, above all in Media Encoder.
3. Check the file:

```json
{"tool": "premiere_check_export", "arguments": {"projectId": "P", "sequenceId": "S", "path": "exports/final.mp4"}}
```

Pass on every entry of `problems`. If the export covered only a part, the difference in duration is expected.
