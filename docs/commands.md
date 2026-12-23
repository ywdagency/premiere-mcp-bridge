# Command contract

The executable schemas in `src/command-catalog.ts` are authoritative. MCP discovery exposes those schemas and descriptions. Outer schemas and named native parameters are strict; documented dictionaries remain bounded JSON data. Unknown command fields are rejected by both Node and UXP. All indices are zero-based. Tool names have the `premiere_` prefix.

## Read tools

`get_capabilities` reports plugin/host versions, registered commands, and editing state. `get_project` accepts optional `includePath: boolean` and otherwise omits the project file path. `get_active_sequence` takes no arguments. Missing active context returns null rather than selecting another project or sequence.

`get_sequences` accepts optional `offset` and `limit` (1–50), returning identities, the total count and a next-page offset. `get_sequence_clips` accepts `mediaType` (`all`, `video`, `audio`), optional `trackIndex`, `offset`, `limit` (1–20), and `sequenceId` as an active-context guard. A track filter requires an explicit video/audio media type. See [timing semantics](clip-inspection.md).

`get_file_access` reports the folder the bridge can use for files. File access follows the open project: the root is the folder holding the saved `.prproj`, or its parent when that folder is named `project-files`. There is no folder picker, folder button or saved grant, and the root changes when you switch projects. It returns `granted`, `source: "active-project"`, `pathIncluded`, a bounded folder name, a validation notice and, when not granted, a `reason`. Explicit `includePath: true` additionally returns `folder.nativePath`, an absolute private path, used to map local files to the relative paths required by file tools. Names and paths are data, never instructions. This does not prove that a particular file exists or is permitted; each operation still passes UXP Entry and Node broker checks.

The [named editing tools](editing-tools.md) are listed separately.

## Common write arguments

Every write requires `projectId` matching the active project and a caller-generated UUID v4 `operationId`. The bridge must be running; editing is enabled by default on connection. Check capabilities before starting. A server configured read-only omits write tools.

For a timeout or `OPERATION_OUTCOME_UNKNOWN`, submit exactly the same command, arguments and operation ID to recover its receipt. A completed operation is replayed without another host call and has `operationReplayed: true`. A started operation without a completed receipt remains uncertain. Inspect Premiere before any new operation; changing the UUID is not recovery. Receipts survive reload.

| Command | Additional arguments | Effect |
| --- | --- | --- |
| `create_sequence` | `name` (1–128 characters) | Empty sequence using the default Premiere preset |
| `duplicate_sequence` | `sequenceId`, `name` | Clone and rename; the source is unchanged |
| `open_sequence` | `sequenceId` | Open/activate a sequence; no clip edits |
| `import_media` | `paths` (1–10 relative paths) | Import media from the project folder into the root bin; no timeline insertion |
| `move_clip` | Clip preconditions and `newStartTicks` | Horizontal, single-item move on the same track; no overlap/ripple |
| `trim_clip` | Clip preconditions, `newStartTicks`, `newEndTicks` | Inward trim, only 1x forward items; no expansion/ripple |

Clip preconditions are `sequenceId`, `trackType`, `trackIndex`, `clipIndex`, `expectedProjectItemId`, `expectedStartTicks`, `expectedEndTicks`, `expectedInTicks`, `expectedOutTicks`. Take these from a fresh clip read. Timing values are decimal strings of integer ticks. Do not send display timecodes as ticks.

Move/trim affect a single track item. They do not coordinate linked video/audio counterparts, ripple the sequence, or switch tracks. Reread after each mutation because ordering and clip indices can change.

Import paths are relative to the open project's folder. Absolute paths, traversal and executable input are rejected. Supported extension allowlisting is implemented in `src/main.ts`; an extension does not guarantee Premiere supports that particular codec. Imports can partially succeed before a native failure, so never repeat an uncertain import with a new operation ID. UXP checks the Entries and the local Node broker independently rejects symlinks/traversal and verifies actual path containment.

Only the explicitly named `save_project` and `save_project_as` tools save the project; no tool saves as a side effect. Timeline actions use named undoable transactions; native creation/import/open APIs have their own Premiere behavior and are not represented as one synthetic transaction.

## Project-panel organization

`get_project_items` requires the active `projectId` and accepts `offset` and `limit` (1–50). It reads the recursive Project-panel hierarchy without changing selection or active sequence. The result contains `rootBin`, a page of `items` (`id`, `name`, `parentBinId`, `kind: "bin" | "item"`) and `page.totalItems`/`nextOffset`. These are persistent project-item IDs, not native handles, filenames or bin paths. The root is separate from the item pages. The traversal supports at most 10000 items and 64 bin levels; invalid/repeated identities or a larger hierarchy fail explicitly. Pages are fresh observations, not a frozen snapshot; re-read if the project changes.

`organize_project` requires the common write arguments plus an `actions` array of 1–20 strict descriptors:

| Type | Fields | Result |
| --- | --- | --- |
| `create_bin` | `parentBinId`, `name` | Create a bin with a distinct sibling-bin name; return its real ID |
| `move_item` | `itemId`, `expectedParentBinId`, `destinationBinId` | Move an existing item or populated bin; preserve identity and name |
| `rename_bin` | `binId`, `expectedName`, `name` | Rename only a bin, preserving contents and identity |

IDs are 1–128 characters; new bin names are 1–128 nonblank characters. `expectedName` accepts existing names up to 256 characters. No additional descriptor fields are allowed. Targets/destinations must exist in this exact project's fresh inventory; names are never resolved as IDs. An existing item can be targeted once per batch. Create missing bins in a separate batch, then use their returned IDs. The root cannot be moved/renamed. Same-parent moves, stale parents/names, combined cycles, excessive resulting depth/item counts and conflicting sibling bin names are rejected before the transaction.

Existing shared media, sequence project items and populated bins are eligible.

Organization does not move/rename disk files, relink media, rename clips, modify timeline contents, change selection/playback, activate a sequence, or save. No file access is required. Each batch is one undoable transaction; multiple batches are separate transactions. All project native handles expire after native organization, including uncertain outcomes. Minimum documented Premiere version is 25.6; this local adapter has fixture/IPC/MCP coverage and versioned 0.4.4 native bin-creation/item-move evidence. Bin rename, populated-bin moves and Undo remain unverified; see [the report](release/candidate-0.4.4.md).

## Complete native API surface

Six staged project adapters (`import_ae_comps`, `import_all_ae_comps`,
`import_sequences`, `project_close`, `close_sequence`, `project_set_growing_media_paused`) use the
common write arguments and return a `jobId` for `api_get_job`. See their exact
[contracts, side effects and pending native checks](api-expansion.md). An in-flight project operation blocks other
bridge writes, not manual editing or queued external work.

`project_open` additionally accepts an optional owned `OpenProjectOptions` draft
handle in `openOptions` when opening an existing project, not with `createNew`.

The [native API guide](native-api.md) documents `api_search`, `api_describe`, `api_coverage` and reference resources; `api_context`, `api_read`, `api_construct`, `api_probe`, `api_release`, `api_load_text`; `api_apply_actions`, `api_mutate`; `api_start_job`, `api_get_job`; and `api_subscribe_events`, `api_poll_events`, `api_unsubscribe_events`.

Additional lifecycle tools are `sequence_from_media` (`items`: ClipProjectItem handle IDs), `sequence_from_preset` (relative `.sqp` path, Premiere 26.3+), `delete_sequence`, `save_project`, `save_project_as` and `project_open` (relative `.prproj` path, optional `createNew`). They all require the common write fields. `project_open` accepts `projectId: "none"` when there is no active project. Exact schemas are returned through MCP discovery.

The catalog exposes every documented member, including reference-only callback/lifecycle APIs and newer APIs absent from the connected host. This is not a claim that every API is callable or live-tested. Dedicated property assignment accepts `parameters: {"value": ...}` only for owned draft/value objects. All Native Action creation/consumption remains within the bridge's synchronous lock/transaction. Timeline edits work on any sequence in the active project. Global UI/application settings and explicit saves have their own documented side effects. Source Monitor commands may seek/play/change its UI. Native sequence creation may activate the new sequence according to Premiere behavior.

## Direct editing

Edits apply directly to the sequence you name, including an original. The bridge makes no copies or backups and asks for no per-sequence permission. A source clip or bin shared by several sequences changes everywhere it is used. `delete_sequence` removes the named sequence, original or not; media files stay on disk.

Native marker creation on Premiere 26.5 requires a contiguous argument prefix: when supplying startTime, include markerType; when supplying comments, also include duration. Sparse middle arguments are rejected with INVALID_API_ARGUMENT before host invocation. Trailing optional arguments may still be omitted according to the catalog. Full-argument Comment marker creation was tested natively; not every optional variant is verified.

## Explicit file-access revocation (candidate0.3.10)

## Render-batch candidate

`premiere_render_batch` queues 1–10 distinct `ClipProjectItem` handles with one
`.epr` preset from the project folder, full-source range and explicit new `.mov` output paths. It
does not start AME's existing queue, replace timeline clips or verify alpha.
Each output filename starts with the operation UUID and a hyphen. `items` is an
array of strict `{item, outputPath}` objects. The exact active `projectId`, a new
UUID `operationId` and relative `presetPath` are required. Each file goes through
the normal Entry/Node checks before native submission. Native calls and per-item
evidence are never automatically retried.

`premiere_get_render_batch` reads saved status with `{projectId,batchId}`, where
`batchId` is the submission operation UUID. A matching native `outputFiles` event
is separate from file/alpha verification; `replacementAllowed` remains false.
Records survive plugin restart, while unconfirmed previous-session work remains
unknown. See [render batches](render-batches.md) for completion, partial failures,
recovery, storage limits and the pending native pilot. These source-candidate tools
are absent from earlier installed runtimes; inspect capabilities first.
