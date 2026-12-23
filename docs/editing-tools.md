# Named editing tools (0.4.26)

47 tools so an agent does not have to assemble common edits from the `premiere_api_*` adapter. 44 wrap documented UXP members; three measure files with FFmpeg. All names carry the `premiere_` prefix. Times are exact integer ticks. None of them saves the project.

| Area | Read | Write |
| --- | --- | --- |
| Timeline | `list_tracks`, `get_sequence_settings`, `get_selection` | `add_clip`, `remove_clips`, `split_clips`, `cut_ranges`, `cut_words`, `set_clip_state`, `set_track`, `set_playhead`, `set_selection` |
| Sequence | | `set_sequence_range`, `set_sequence_settings` |
| Effects | `list_clip_effects`, `list_available_effects` | `add_effect`, `remove_effect`, `set_effect_param`, `remove_keyframes`, `animate_clip`, `copy_effects` |
| Sound | `find_silence`, `find_audio_offset` | `fade_audio` |
| Transitions, titles | | `add_transition`, `remove_transition`, `insert_mogrt`, `add_captions`, `add_transcript_captions`, `set_graphic_text` |
| Markers | `list_markers` | `add_marker`, `update_marker`, `remove_marker` |
| Media | `get_item_info`, `list_offline_media` | `create_subclip`, `attach_proxy`, `relink_media` |
| Speech | `get_clip_transcript`, `get_sequence_transcript` | `transcribe_clip` |
| Export | `check_export` | `export_frame`, `export_sequence`, `export_timeline` |

All writes work directly on any sequence in the open project; no copy, backup or permission step is needed. Exports return a `jobId` for `premiere_api_get_job`.

## Splitting and cutting

Premiere UXP has no razor. `split_clips` copies a crossing clip past the end of the sequence, trims both halves and moves the right half back. `cut_ranges` splits at every boundary, removes the material inside on all video and audio tracks and, with `closeGaps`, moves later clips left. Both handle linked copies, use several undo steps and report `OPERATION_OUTCOME_UNKNOWN` if the edit stops part way. They refuse tracks with transitions and clips that are not 1x forward; closing gaps also refuses caption tracks. Markers do not move. Limits: 200 clips and 10 ranges per call.

## Pauses and sync by sound

`find_silence` measures loudness on one audio track of the active sequence and returns frame-aligned pauses for `cut_ranges`. It also returns the quiet and loud levels of the track: put `thresholdDb` between them when the default of -40 dBFS finds too much or too little. `cut_ranges` takes 10 ranges at a time. With `closeGaps`, send the last ranges first, so that earlier times stay valid. Other tracks are not considered: music under a pause is cut with it.

`find_audio_offset` compares two audio clips of the active sequence and returns `newStartTicks` for the second one. Use it only when `reliable` is true, and move the linked video by the same amount, because `move_clip` moves one clip. `reliable` needs matching waveforms, or loudness patterns that match much better than different speech does. It measures one offset, so clock drift over a long recording is not corrected.

Both read source files, so the media must be in the project folder and each clip must be 1x forward. Nested sequences, multicam and merged clips are not measured. Clips that could not be measured are listed with a reason. Source times are assumed to count from the start of the media file; check this on subclips before cutting them.

These tools and `check_export` need FFmpeg. The server looks in `PREMIERE_MCP_FFMPEG_DIR`, `PATH` and the usual macOS folders, and returns `FFMPEG_NOT_FOUND` when it is missing. A call stops after 50 seconds; use a shorter range for long files.

## Cutting and captioning by speech

`transcribe_clip` (Premiere 26.5) starts Premiere's own speech-to-text for one source item and returns a `jobId`. It refuses a language whose pack is not installed. `get_sequence_transcript` then maps existing transcripts to sequence ticks, as words or as ready caption rows. `cut_words` removes word ranges on all tracks, together with the pause after them; `expectedText` stops a cut when the indices no longer match. Read the transcript again after every cut. `add_transcript_captions` builds the rows from the same words and places one template per row; continue with `firstCaption` while it returns `nextCaption`.

## Copying effects and audio fades

`copy_effects` copies added effects, motion and opacity (or volume) or both, with values and keyframes, to up to 10 clips. Effects are added after the ones already there. Curves, masks and other custom data are not readable through UXP: they are named in `skippedParameters` and need a manual copy. `fade_audio` writes volume keyframes from silence to the current level and back; it refuses clips that already have volume keyframes. Both use the keyframe time base described under Clip animation.

## Source media

`create_subclip` (Premiere 26.3) takes source ticks. `list_offline_media` lists missing items and same-named files found in the project folder; pass one of them to `relink_media`. A missing After Effects composition is marked `linkedComposition` and gets no candidates: its project file is not media. A name match is not proof that it is the same recording. `attach_proxy` and `relink_media` cannot be undone in Premiere and change every use of the item.

## Checking an export

`check_export` reads a finished file: duration, frame size and rate, codecs, audio streams, loudness and true peak. With `sequenceId` it compares duration, size and rate to the whole sequence. `problems` lists silent or clipping audio, missing streams, mismatches and a file that is still being written. It does not look at the picture.

## Animated subtitles

`add_captions` (Premiere 27.0) places one `.mogrt` per row, trims it to the row and sets its text. The motion comes from the template; send one row per phrase or per word. The template must be inside the project folder, and the video track must be empty from the first row on. Up to 20 rows per call; when the request is about to expire the tool stops between rows and returns `nextRow`. Rows are sequence ticks. `get_clip_transcript` returns source seconds, so map them through the clip: `sequence start + (source time - source In)`. `set_graphic_text` changes the text, font or size of a placed template.

These are graphics, not caption-track items, so they are burned into the picture and cannot be exported as a sidecar file.

## Clip animation

`animate_clip` writes 2–20 keyframes for position, scale, rotation, anchor or opacity in one call, with linear, eased or hold interpolation. Offsets count from the visible clip start. By default a keyframe is written at the clip's source In point plus the offset. This time base is an assumption until checked in Premiere; `timeBase` switches it to `clip` or `sequence`. Read `list_clip_effects` first for the current values and units.

## Not available in Premiere UXP (through 27.0 documentation)

Clip speed, reverse and freeze frame; creating or editing caption-track items; adding or deleting tracks; audio transitions; link/unlink and nest as timeline commands; creating adjustment layers or plain text titles; track lock. ExtendScript, QE and CEP stay excluded by project policy.

## Verification

Live in Premiere 27.0.1: `add_marker` and `remove_marker` on an original sequence (one marker added, read back and removed, nothing else changed). Read-only checks on the open project: tracks, clips, markers, effects, `list_offline_media`, `get_sequence_transcript` (the sources had no transcript, so no words), and the FFmpeg tools `find_silence`, `find_audio_offset` and `check_export` on project files. The FFmpeg tools were also tested on generated files, and `find_audio_offset` on real speech with simulated second microphones. Everything else is fixture-tested only. Check cutting, `add_clip`, keyframe time bases, volume scale, templates, `copy_effects`, `relink_media`, the exports and real two-recorder sync on a disposable project first.
