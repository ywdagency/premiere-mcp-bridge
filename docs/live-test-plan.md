# Joint live verification plan

> Historical plan from before 0.4.25. Its backup, authorization and working-copy steps no longer apply. Current evidence is in [docs/release](release/README.md).

This is a **plan**, not evidence. No native writes, project import/close/save,
installation, reload or AE operation were performed by the API-expansion work.
The owner subsequently requested final build checks. Execute only the authorized
Premiere fixture scope; this does not authorize work in the separate AE bridge,
changes to private projects or application controls through a fallback UI route.

## Fixtures and evidence

Premiere operation and verification use MCP data only. Do not inspect application
windows, capture screenshots or export/extract frames as a visual-verification
substitute. Picture, motion appearance and audible quality require owner review.

Confirm host/plugin versions and that manual editing is stopped. Use separate
disposable Premiere and AE projects, never the owner's real work for lifecycle,
export or global-setting checks. Create and verify retained sequence backups
before edits as required by the editing skill. Do not remove those backups without
owner instruction. Save/open/close tests are deliberate standalone actions.

Prepare short synthetic video/audio, mono/stereo sources, a still, non-ASCII names,
a second `.prproj` with known sequence GUIDs, an `.aep` with two known composition
names and a compatible `.mogrt`. Include proxies, audio-only/empty sequences,
captions/transcripts and offline media where relevant. Missing codecs, language
packs or fixtures yield `blocked-by-fixture`, never an invented pass.

Create the private checklist without touching an application:

```sh
node scripts/prepare-live-verification.mjs
```

The ignored `artifacts/api-verification/` run records contain all 707 IDs marked
`not-run`. Prior checks are context only. Record tool/member/arguments, operation
UUID, before/after state, job/receipt outcome and private evidence paths. Add
variants and expected/observed results per member. Never publish raw project/media
names or run files. Promote sanitized verified claims into
`data/live-verification.json` and the host report, then regenerate the matrix.

## Scenarios and required postconditions

| ID | Scope | Verify |
| --- | --- | --- |
| P01 | Project context, selected/all AE imports, selected/all sequence imports, pauseGrowing, explicit open/save/Save As/close | Inventories match chosen scope; imported content protected; no unsolicited save; Cancel preserves dirty project; reopening invalidates ownership/handles. Close only a disposable project after jobs finish. |
| P02 | Create/clone/from-media/from-preset/subsequence; settings, work area, selection | Correct ownership, preserved input/backup and settings; context changes only by explicit commands. Test nesting/shared media independently. |
| P03 | Video insert/overwrite/clone/move/trim/remove/ripple/speed/reverse | Exact ticks, retained source ranges, track, gaps/overlaps, ripple extent and linked A/V offsets. Native Actions differ from narrower convenience tools. |
| P04 | Audio tracks/items, mute and exposed audio parameters | Timing/channel/track state; audible-quality claims require owner-supplied listening review. |
| P05 | Effect add/order/remove and typed parameter values | IDs/counts, clamped values, source protection through MCP; rendered appearance/audio remain owner-reviewed. |
| P06 | Scalar/point animation and supported interpolation | Key count/ticks/values, sampled values, animation enable/disable and interpolation. |
| P07 | Transition creation/options/add/remove | Match name, alignment, duration, placement and structural boundary metadata; appearance remains owner-reviewed. |
| P08 | Media/bins/subclips/proxy/relink/interpretation/LUT/metadata | Asset-content mutations require ownership; shared sources/unowned descendants stay protected. Test dedicated non-destructive bin organization separately below. Invalid grants/paths never reach native file operations. |
| P09 | File/library MOGRT insertion and exposed parameters | Correct template/time, parameter types through MCP; rendered appearance remains owner-reviewed. Probe version-dependent classes; missing fonts/assets recorded. |
| P10 | Caption inventory/items/mute/rename | Actual exposed data distinguished from empty/unsupported results; no unproven caption text authoring. |
| P11 | Marker types/color/text/timing/removal | Exact read-back, intended IDs only; returned text remains data. |
| P12 | Transcript reads/export/languages/transcribe/import | Actual text/segments/language and owned asset identity; shared source protected. |
| P13 | Frame/sequence/file/item exports, XML/AAF/OTIO, AME | Output exists, opens and has expected dimensions/duration/content; false is failure, queued is not finished. Keep owner's existing queue out of tests. |
| P14 | Events/jobs | Callback identity, cursors/drop counters, native completion and unsubscribe; unload does not imply job cancellation. |
| P15 | Source Monitor | Explicit item/playhead/playback changes; reads leave visible context unchanged. |
| P16 | Application/preferences/cache/scratch/ingest | Record old values and restoration first; destructive/unbounded tests need a scoped owner decision. Cache purge cannot be undone. |
| P17 | Object-mask presence/C2PA | Fixtures with/without data; unavailable APIs recorded, no invented mask authoring endpoint. |
| P18 | Constructors/enums/time/geometry | Native types, exact ticks, frame alignment, negative/subframe/long time and installed-version differences. |
| P19 | Transport and recovery across writes | Journal before native call; same UUID/payload replays original job/result; conflict rejects; timeout/reload never silently retries. Pending project job blocks competing writes. |
| P20 | Two independent bridges | Either host can be absent; names/URIs/session references isolated; no implicit launch/save/restart/edit in the other application. |

A completed scenario does not pass every API in its domain. Record representative
valid/invalid arguments and important variants per member. Test callback plumbing
through its consuming operation; label declarative alternatives separately from
native execution. Use `unsupported-host`, `blocked-by-fixture`, `failed` and
`passed` distinctly.

## Project-bin organization: pending native check

The 0.4.4 `get_project_items` / `organize_project` path has automated fixture,
IPC and MCP contract checks. Owner-authorized native creation of nine bins and
moves of 218 existing items were checked in Premiere 26.5; see the
[versioned report](release/candidate-0.4.4.md). Bin rename, populated-bin moves,
Undo and broader failure variants below remain pending.
Use a disposable project with nested/populated bins, duplicate media names,
non-ASCII bin names, a sequence ProjectItem, shared source media used by both an
original sequence and a retained backup, and an offline item. Record executing
plugin/host versions and probe the exact FolderItem Actions and synchronous
ProjectItem identity/parent getters before writing.

Read all inventory pages and capture media identities/paths, clip timing/source
ranges, tracks/effects, active sequence, selection and playhead through supported
MCP getters. Create bins, reuse returned IDs, move existing shared media and
sequence items, move a populated bin and rename only bins. Verify actual names,
IDs, parents and unchanged sequence/media state. Verify that no file grant,
picker, relink/import, implicit save or new ownership occurred and that generic
source rename/deletion/content edits remain rejected. Test stale parents/names,
combined cycles, root mutation, ambiguous bin names and same-UUID receipt replay.

Have the owner test Premiere Undo for each batch and confirm organization returns
without timeline/media changes. Do not use UI automation or invent an Undo API.
Record native structure checks separately from this owner observation. A
multi-batch sort has multiple Undo entries; a receipt replay never creates a
second transaction. Keep results private until sanitized and versioned in a
verification report. Source-only implementation does not authorize installation,
application reload or tests on a private working project.

## Render batches and alpha replacement: pending native pilot

The 0.4.6 candidate has automated submission/event/journal tests only. Installation
or a change of live project context requires the owner's suitable testing window.
Use a disposable project and known synthetic transparent composition, separate
from the editor's active project and render work. Record exact candidate artifact
hash, Premiere/UXP/AME versions and probe the encoder/event members first. Do not
launch unrelated queue entries, change global preferences or operate another bridge.

Queue two known distinct full-source items, one repeated/cut into different source
ranges on the test timeline. Use a reviewed alpha-capable `.epr`, source dimensions
and frame rate, and unique operation-prefixed outputs. Verify the explicit startQueueImmediately:false behavior in the test host;
record actual queue state rather than inferring it from the flag. The owner can deliberately start only these disposable test
jobs in an empty test queue. Record actual Promise and event order, including
`jobID` and exact output-file correlation. Test cancellation/error, absent/malformed
events, transport restart and actual plugin unload without resubmission. A
fulfilled Promise, a 100% progress value or a stable file size is not completion.

Independently inspect completed output readability, full source duration/range,
dimensions, frame rate, alpha channel and transparency against known transparent
and opaque pixels. Owner review of alpha edges/appearance is separate from file
metadata. Document Dynamic Link support or the exact native failure; do not report
it as supported based on the parameter type or use AE as an unrequested fallback.

Before any replacement implementation is enabled, prove a native strategy that
preserves or safely retains the complete original clip state. Exercise trimmed
and repeated occurrences, non-unit/reversed speed, Motion/Opacity and other
effects, interpolation/keys, disabled state, linked audio and exact track/ticks.
Recreate a fresh verified direct backup and exact scoped authorization. No shared
media relink is permitted. Restoration must reconstruct those exact original
occurrences without disturbing unrelated edits, not merely swap the project item.
Concurrent manual changes must reject replacement/restoration rather than revert
the source against an old snapshot. Label any custom restoration distinctly from
Adobe native Restore Unrendered. These replacement checks remain unimplemented,
not fixture passes or host passes.

## Failure and recovery

Stop an affected scenario at the first mismatch. Inspect state and receipts;
recover with the original UUID/payload, never repeat uncertain work under a new
ID. Do not revert manual changes against an old snapshot. Cancellation is not
rollback. Record a minimal synthetic reproducer, fix the contract and run local
tests before repeating that scenario in the host.

After Premiere, use the AE bridge's actual catalog to prepare its own member run.
Cover supported project/composition/layer/property/keyframe/effect/text/shape/
camera/light/import/render APIs, rather than copying Premiere's classes/units.
