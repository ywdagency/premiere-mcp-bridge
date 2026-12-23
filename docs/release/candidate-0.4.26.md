# Local candidate 0.4.26

This unpublished build adds 13 [named editing tools](../editing-tools.md). The server lists 91 tools, 34 of them read-only, and the [premiere-editing agent skill](../../skills/premiere-editing/SKILL.md) ships in `skills/premiere-editing`. Dependencies parse5 8.1.1 and cross-spawn 7.1.2 are updated; `npm audit` reports no vulnerabilities.

- Sound: `find_silence`, `find_audio_offset`, `fade_audio`.
- Speech: `transcribe_clip`, `get_sequence_transcript`, `cut_words`, `add_transcript_captions`.
- Effects: `copy_effects`.
- Source media: `create_subclip`, `attach_proxy`, `list_offline_media`, `relink_media`.
- Export: `check_export`.

`find_silence`, `find_audio_offset` and `check_export` run in the Node server and need FFmpeg on the computer. They start `ffmpeg` or `ffprobe` directly with fixed arguments, only on media files inside the project folder, with network protocols and playlist formats switched off. The other tools do not need it.

## Verification

Automated tests, type check and build pass. The FFmpeg tools were tested on generated audio and video files. On 2026-12-22 the installed build was read-tested in Premiere 27.0.1 on macOS with a project of 99 items: connection and version, sequence and track reads, `list_offline_media`, `find_silence`, `find_audio_offset` and `check_export`. `get_sequence_transcript` ran, but the sources had no transcript, so it returned no words.

That test found two faults, corrected in the Node server; the plugin is unchanged. `find_audio_offset` called two different sentences the same sound: on 1656 pairs of different speech fragments the old rule accepted 176, the new one none, while 635 of 639 matching pairs with simulated second microphones are still found. Real two-recorder material has not been tested. `list_offline_media` offered an After Effects project file as replacement media.

None of the new editing commands has been run in Premiere; they were tested against an in-memory host only. Unverified host behavior: word timing in Premiere transcripts, the volume parameter and its scale, keyframe time base, copied parameter values, subclip source times, proxy and relink results.
