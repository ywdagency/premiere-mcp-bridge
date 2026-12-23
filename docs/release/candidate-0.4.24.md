# Local candidate 0.4.24

This unpublished build adds `add_captions` and `set_graphic_text` (Premiere 27.0) and `animate_clip` to the [named editing tools](../editing-tools.md). `list_clip_effects` now shows the text of graphic templates.

## Verification

Automated tests, type check and build pass against an in-memory host only. Nothing in this build has been run in Premiere. Unverified host behavior: template insertion without an audio track, the native text round trip, trimming a template, and the keyframe time base.
