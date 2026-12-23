# Named editing tools (0.4.23)

31 tools that wrap documented UXP members so an agent does not have to assemble them from the `premiere_api_*` adapter. All names carry the `premiere_` prefix. Times are exact integer ticks. None of them saves the project.

| Area | Read | Write |
| --- | --- | --- |
| Timeline | `list_tracks`, `get_sequence_settings`, `get_selection` | `add_clip`, `remove_clips`, `split_clips`, `cut_ranges`, `set_clip_state`, `set_track`, `set_playhead`, `set_selection` |
| Sequence | | `set_sequence_range`, `set_sequence_settings` |
| Effects | `list_clip_effects`, `list_available_effects` | `add_effect`, `remove_effect`, `set_effect_param`, `remove_keyframes` |
| Transitions, titles | | `add_transition`, `remove_transition`, `insert_mogrt` |
| Markers | `list_markers` | `add_marker`, `update_marker`, `remove_marker` |
| Media | `get_item_info`, `get_clip_transcript` | |
| Export | | `export_frame`, `export_sequence`, `export_timeline` |

Timeline, effect, transition, marker, track and sequence writes need a bridge working copy or an explicitly authorized sequence (a video-track-only grant is not enough). `set_playhead`, `set_selection` and exports do not change timeline content and work on any sequence. Exports return a `jobId` for `premiere_api_get_job`.

## Splitting and cutting

Premiere UXP has no razor. `split_clips` copies a crossing clip past the end of the sequence, trims both halves and moves the right half back. `cut_ranges` splits at every boundary, removes the material inside on all video and audio tracks and, with `closeGaps`, moves later clips left. Both handle linked copies, use several undo steps and report `OPERATION_OUTCOME_UNKNOWN` if the edit stops part way. They refuse tracks with transitions and clips that are not 1x forward; closing gaps also refuses caption tracks. Markers do not move. Limits: 200 clips and 10 ranges per call.

## Not available in Premiere UXP (through 27.0 documentation)

Clip speed, reverse and freeze frame; creating or editing captions; adding or deleting tracks; audio transitions; link/unlink and nest as timeline commands; creating adjustment layers or plain text titles; track lock. Editing MOGRT text needs the 27.0 `MogrtText` API, which the pinned 26.5 catalog does not include. ExtendScript, QE and CEP stay excluded by project policy.

## Verification

Fixture tests only. None of these tools has been run in Premiere. Check them on a disposable project first, especially `split_clips`, `cut_ranges`, `add_clip`, keyframe time bases, `insert_mogrt` and the exports.
