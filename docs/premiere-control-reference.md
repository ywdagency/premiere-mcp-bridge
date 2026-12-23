# Adobe control reference

The 0.4.6 source candidate refreshed the full pin on 2026-11-14 to AdobeDocs
`ffa53e0dab56c421ef2ac665b66ed370e3a1d675`; member signatures/metadata were unchanged.
`EncoderManager#encodeProjectItem`, full-source `workArea:0` and encoder event
payloads were checked against the official reference and Adobe sample commit
`ad89029bb8d587b58f8e9a86292b0aa0159dc4f4`. `jobID`/`outputFiles` are the sample's
completion payload, not `jobId`; only exact output-file correlation is used in
the [new coordinator](render-batches.md). Minimum version 25.6 does not establish
native Dynamic Link/alpha behavior on 26.5. No native candidate check was run.

Checked 2026-10-28 against official Adobe documentation. Use the exact method's documented minimum version before adding a tool. The bridge baseline is Premiere 25.6. A page documenting a 27.0 method does not establish support in an installed 26.x release.

| Area | Official reference | Bridge use / minimum |
| --- | --- | --- |
| Host metadata | [UXP host](https://developer.adobe.com/premiere-pro/uxp/uxp-api/reference-js/modules/uxp/host-information/host) | Report connected version |
| Project | [Project](https://developer.adobe.com/premiere-pro/uxp/ppro-reference/classes/project/) | Active project, sequence inventory, create/import/open, locks and transactions; 25.6 |
| Sequence | [Sequence](https://developer.adobe.com/premiere-pro/uxp/ppro-reference/classes/sequence/) | Metadata, track access, clone action; 25.6 |
| Project items | [ProjectItem](https://developer.adobe.com/premiere-pro/uxp/ppro-reference/classes/projectitem/) | Identity, cast root bin, rename clone; 25.6 |
| Video | [VideoTrack](https://developer.adobe.com/premiere-pro/uxp/ppro-reference/classes/videotrack/), [VideoClipTrackItem](https://developer.adobe.com/premiere-pro/uxp/ppro-reference/classes/videocliptrackitem/) | Clip getters and move/trim actions; 25.6 |
| Audio | [AudioTrack](https://developer.adobe.com/premiere-pro/uxp/ppro-reference/classes/audiotrack/), [AudioClipTrackItem](https://developer.adobe.com/premiere-pro/uxp/ppro-reference/classes/audiocliptrackitem/) | Clip getters and move/trim actions; 25.6 |
| Time | [TickTime](https://developer.adobe.com/premiere-pro/uxp/ppro-reference/classes/ticktime/) | Exact string ticks and native add/subtract; 25.6 |
| Storage | [FileSystemProvider](https://developer.adobe.com/premiere-pro/uxp/uxp-api/reference-js/modules/uxp/persistent-file-storage/file-system-provider/) | `getDataFolder()` without interaction; `getEntryWithUrl` under fullAccess for the open project's folder |
| Loading/debugging | [Plugin workflows](https://developer.adobe.com/premiere-pro/uxp/plugins/tutorials/udt-deep-dive/plugin-workflows/), [Debugging](https://developer.adobe.com/uxp/guides/how-to/debugging/) | Unload/Load for manifest changes; Reload for code |
| Public update check and browser link | [Network](https://developer.adobe.com/premiere-pro/uxp/resources/recipes/network/), [shell.openExternal](https://developer.adobe.com/premiere-pro/uxp/resources/recipes/external-process/) | Fixed public GET and user-clicked HTTPS links; Premiere 25.6 / Manifest v5 documented minimum, native behavior not yet verified |

**Action lifetime matters.** All `create*Action()` calls must execute inside `lockedAccess()` or `executeTransaction()`. `addAction()` must execute inside the transaction callback. Do not create an Action first and only then acquire the lock. See Adobe's [action lock rule](https://github.com/adobe/eslint-plugin-premierepro/blob/main/docs/rules/require-action-lock-scope.md), [action scope escape rule](https://github.com/adobe/eslint-plugin-premierepro/blob/main/docs/rules/no-action-scope-escape-type-checked.md) and [official samples](https://github.com/AdobeDocs/uxp-premiere-pro-samples).

The transaction helper receives an action factory and executes it synchronously inside the locked transaction. Do not pass pre-created native Action objects or use async callbacks. Adobe’s UXP changelog places native TickTime timecode conversion, the TimeDisplay constructor and the MogrtText/MogrtComment APIs in 27.0. The catalog retains the older pinned labels and gates these members at 27.0. Premiere 26.5 uses the Bridge’s Node timecode formatter. The current ProjectConverter reference places Final Cut Pro XML and OTIO at 26.2. `createSequenceWithPresetPath` is 26.3; baseline empty-sequence creation uses `createSequence(name)` and the default preset.

The [UXP changelog](https://developer.adobe.com/premiere-pro/uxp/changelog/) and current DOM reference take precedence over cached types, old CEP/ExtendScript tutorials or community QE workarounds. This bridge does not expose QE or arbitrary scripting.

`ClipProjectItem.cast` and `ProjectItem.cast` are documented from 25.6. The specialized ClipProjectItem wrapper does not expose `ProjectItem#getId`: obtain identity through `ProjectItem.cast(clip).getId()` while retaining the clip wrapper for its own APIs. This distinction was verified in Premiere 26.5 when reading an existing transcript. `Transcript.exportToJSON` is documented from 25.6 and `Transcript.hasTranscript` from 26.3; these are reads, distinct from creating or importing a transcript.

The full pinned DOM catalog is in `data/adobe-api.json`, generated with SDK types 26.5.0. Read [native API behavior](native-api.md) and [actual host checks](live-verification-26.5.md). The 26.5 changelog corrects stale method Since labels for Media/Transcript and adds WorkAreaUtils/MediaManager/C2PAService. The 26.3 changelog establishes track-name actions, subclips, AAF, ObjectMaskUtils, language queries and EncoderManager queue/XMP helpers. Corrected metadata retains the page's original Since label. Current samples/reference pages also contain APIs newer than the installed host; native probing is mandatory when availability is uncertain.

The API-expansion audit on 2026-10-29 checked the current Project and
CloseProjectOptions references. `Project#closeSequence` now states Since 26.2;
the generator applies that conservative minimum while retaining the pinned
page's older label and an explicit correction note. New named import/close/
growing-media contracts are [staged, not live-verified](api-expansion.md).

For file operations, [UXP fs](https://developer.adobe.com/premiere-pro/uxp/uxp-api/reference-js/modules/fs/fs) documents scheme-based lstat. In the tested host, bare native paths fail, Entry URLs work, Stats lacks isSymbolicLink, and URL lstat follows a link. Production file metadata uses Entry.getMetadata; the Node file broker performs independent real filesystem checks before native path calls. Do not rely on UXP lstat alone for containment.

For general Premiere usage, use the [official Premiere Help](https://helpx.adobe.com/premiere/desktop.html) and check the connected host version before giving version-sensitive UI advice. General Help describes the desktop application; only the documented UXP reference and actual host checks establish bridge API support.

Project-bin organization was checked against the current official [FolderItem](https://developer.adobe.com/premiere-pro/uxp/ppro-reference/classes/folderitem/) and [ProjectItem](https://developer.adobe.com/premiere-pro/uxp/ppro-reference/classes/projectitem/) references on 2026-10-31. `Project#getRootItem`, `ProjectItem.cast`, `ProjectItem#getId`, `ProjectItem#getParentBin`, `FolderItem.cast`, `FolderItem#getItems`, `createBinAction(name, makeUnique)`, `createMoveItemAction(item, newParent)` and `createRenameBinAction(name)` are documented from 25.6 and already present in the pinned catalog/contracts. `getParentBin` is a synchronous getter; it is used for precondition checks inside the lock. The dedicated organization adapter does not use the 27.0 `FolderItem.type` enum. This is documentation evidence, not native organization/Undo verification; see the [pending live scenario](live-test-plan.md#project-bin-organization-pending-native-check).
