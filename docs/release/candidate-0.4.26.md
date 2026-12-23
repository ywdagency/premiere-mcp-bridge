# Local candidate 0.4.26

This unpublished build adds 13 [named editing tools](../editing-tools.md).

- Sound: `find_silence`, `find_audio_offset`, `fade_audio`.
- Speech: `transcribe_clip`, `get_sequence_transcript`, `cut_words`, `add_transcript_captions`.
- Effects: `copy_effects`.
- Source media: `create_subclip`, `attach_proxy`, `list_offline_media`, `relink_media`.
- Export: `check_export`.

`find_silence`, `find_audio_offset` and `check_export` run in the Node server and need FFmpeg on the computer. They start `ffmpeg` or `ffprobe` directly with fixed arguments, only on media files inside the project folder, with network protocols and playlist formats switched off. The other tools do not need it.

## Verification

Automated tests, type check and build pass. The FFmpeg tools were tested on generated audio and video files. The Premiere side was tested against an in-memory host only: none of the new commands has been run in Premiere. Unverified host behavior: word timing in Premiere transcripts, the volume parameter and its scale, keyframe time base, copied parameter values, subclip source times, proxy and relink results.
