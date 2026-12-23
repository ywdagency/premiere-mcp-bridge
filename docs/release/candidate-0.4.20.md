# Local candidate 0.4.20

This unpublished build adds reusable chat working copies and English backup settings. It moves operation receipts into a dedicated journal so Premiere can poll the transport queue without enumerating historical writes. Both legacy and migrated receipts remain available for same-ID recovery.

## Package and runtime

The 10-file CCX passed checksum and source-payload validation. Adobe UPIA installed the matching local build on macOS. Doctor confirmed that the external Premiere panel was running 0.4.20 and all commands were registered. The existing managed companion and its automatic update preference were retained.

The local migration moved 1,998 journal files and verified every file's content hash. The regression fixture independently verified a legacy receipt through migration, replay, and recovery without a live host.

## Live chat edits

The installed panel sent an edit task to Codex on a test timeline using the existing word transcript. Two turns removed 316 frames across four pauses on the same WORK ID. Independent reads verified identical retained ranges on the video and audio tracks, continuous cuts and matching source and backup layouts. No project save was requested.

Premiere 26.5 reported forward playback as numeric zero. The initial edit succeeded but the result check rejected the numeric representation. The local companion was corrected and reapplied without a Premiere restart. The follow-up cut passed the corrected verification. Picture and audible pacing were outside this structural check.

The automated suite passed 282 tests, including operation journal migration, same-ID recovery, cut verification and scoped Settings cleanup fixtures.
