# Use Premiere MCP Bridge

The plugin connects Premiere to a local AI client. You give the client a task in ordinary language; the client discovers MCP tools and calls them. The Premiere panel contains the bridge status and a conversation for the active saved project. Select the conversation title to switch among chats for the active project. The menu shows the project and sequence and marks the current chat. Use the **+** beside Settings to start a conversation in place. Hover over or focus the bridge indicator to see connection and reply status. The message field expands as you type. Use the **Send** arrow on the right or press Enter to show your message immediately. The same control becomes **Stop** while a reply is in progress. A line under the field shows the current reply stage. If another Codex app is using the session, the companion waits briefly. If the session stays occupied, **Retry** runs the saved message in the same chat. Stop cancels the wait. Shift+Enter inserts a line break. On macOS, the local companion keeps chat history across restarts. Open **Settings** in the status strip to manage your agents. Claude Code starts as **Not connected**. Click **Connect** to enable it. Click **Use** when you want to select it for chat. Each conversation uses the agent that started it. The existing external MCP connection remains available.

## Install and make the first connection

Follow [installation](installation.md) for the exact reviewed version. You need macOS, Node.js 22+, Creative Cloud Desktop, Premiere and a local MCP-capable client. Adobe and the AI client have their own accounts/licensing. This preview was natively checked on Premiere 26.5 / Apple Silicon; other configurations are not collectively verified.

Install the matching CCX through the documented CLI, enable Premiere Developer Mode, then open Window → UXP Plugins → Premiere MCP Bridge. Open/trust the source clone in Codex and reconnect its MCP process; other clients merge the JSON described in [client setup](clients.md). The server runs on the same computer and user account as Premiere. No bridge URL, API key or connection folder is needed.

Start with the documented --read-only installation/configuration. After opening the panel, run npm run doctor from that clone. A passing doctor confirms executing version and connection, not every editing operation.

Example first prompt:

> Check the bridge and Premiere versions, then tell me whether a project and active sequence are open. Do not edit, activate, export or save anything.

Example inspection prompt:

> Read the active sequence and its clips, including every required page. Summarize the tracks and exact timeline positions. Do not request media paths or change the timeline.

## Panel and client controls

| Control | What it does |
| --- | --- |
| Stop | Blocks bridge access. |
| Launch | Resumes the plugin transport with editing available. It does not launch Premiere or the AI client. |
| Reload in the plugin panel | Restarts transport and preserves session handles, jobs, working ownership and receipts. It does not load newly installed JavaScript or refresh the client's tool list. |
| Reconnect/restart MCP in the client | Starts the client's server process again and refreshes tools/configuration. |
| npm run doctor | Reads the executing version and basic project context. A version mismatch means setup is unfinished. |

The panel's Running state means the plugin transport is ready; it does not prove that a particular agent is connected. After a CCX upgrade, an older loaded JavaScript runtime may need a normal owner-controlled Premiere quit/reopen. Save work yourself before restarting. See [troubleshooting](troubleshooting.md).

## Enable an editing workflow

An inspection-only server omits write tools. When ready to edit, run npm run setup from the same clone and reconnect the client; no plugin reinstall is needed to change this client mode. Return to inspection-only with npm run setup -- --read-only and reconnect again. Other client generators accept the same flag and return configuration for manual merge.

Name the intended sequence and describe the result. Normal edits should preserve the input, a separate verified BACKUP and a separate WORK copy. Ask the agent to inspect the current timeline, verify the backup independently and report the result. Do not edit the same project concurrently with the agent; a context-change rejection is a reason to inspect current state, not restore an old snapshot.

Example editing prompt, to submit only when you intend an edit:

> From the active sequence, create and verify a separate BACKUP and a WORK copy. On WORK, move the first video clip and its corresponding audio one frame later, preserving their alignment and source ranges. Verify the result and keep both originals. Do not save the project.

Move/trim convenience tools affect one track item at a time and do not automatically synchronize linked A/V or ripple other clips. The agent must inspect and handle all intended counterparts. Broader native actions have their own documented semantics.

Existing-source edits require your explicit instruction for that exact sequence and a verified direct backup created in the current session. The agent can grant that limited permission with premiere_authorize_sequence and revoke it with premiere_revoke_sequence_authorization. This does not permit deleting the source or changing shared media. Copies/authorizations are session-scoped; a saved WORK name is not permission after plugin unload.

Since 0.4.2 all panel controls visibly react to hover, press and keyboard focus. Reload shows Starting/Reloading while connecting; Files shows Choosing while its dialog is open. Busy controls ignore duplicate clicks. The version link shows Opening and, if Adobe cannot open the browser, Try again. Hover alone never performs an action.

## Organize an existing project

Agents can use the new project inventory and organization tools to create/rename bins and sort existing materials and sequence items into them. For example:

> Sort this project's existing materials into Footage, Audio, Graphics and Sequences bins. Reuse suitable existing bins. Keep filenames, media links and all timelines unchanged. Do not save the project.

This changes only the Project panel's folder structure. It needs no file access or sequence copies and preserves protection against source deletion/content edits. The agent works in batches of up to 20 actions, checks the actual result and reports any uncompleted batches. Keep manual project reorganization idle during the operation. Each batch has its own Premiere Undo transaction. Use a plugin and MCP server exposing these commands. Preview 0.4.4 has native creation/item-move verification on Premiere 26.5; bin rename, populated-bin moves and Undo remain unverified. See [the report](release/candidate-0.4.4.md).

## Files, saves and exports

File access follows the open project: the root is the folder holding the saved `.prproj`, or its parent when that folder is named `project-files`. There is no folder picker, folder button or saved grant, and the root changes when you switch projects. The agent can check it with premiere_get_file_access and requests the private path only when needed. Commands use paths relative to that folder and still validate each file.

Save the project in its own folder. An unsaved project, or one saved directly on a volume root, in your home folder, Desktop, Documents, Downloads or Movies, gets no file access. Files that live outside the project folder, such as a shared music or intro library, have to be copied into it first.

## If a command fails

If the client has no tools, inspect its configuration/trust and reconnect it. If tools report PLUGIN_NOT_LOADED, check Premiere, the installed panel and Launch. If doctor reports a version mismatch, compare the source/installer/running versions rather than choosing a folder or changing permissions.

After a write timeout, tell the agent to recover the identical request/operation ID and inspect the outcome. A new ID is a new operation and can duplicate work. Do not repeatedly ask it to retry an unknown edit or import. Existing-source protection, stale context and unsupported API errors are documented in [troubleshooting](troubleshooting.md).

For a public bug report, include versions, the tool/error code and a synthetic reproduction. Remove personal paths, names, transcripts and raw logs. Security reports use [SECURITY.md](../SECURITY.md), not public issues. The preview's [verification scope](release/final-review-0.3.8.md) is separate from catalog coverage.

## Updates

There is no automatic updater. Choose a reviewed published version, check out its matching source tag, install its dependencies and run the documented onboard validation before --install. Regenerate the client configuration and reconnect after an update or moving the clone. Preserve receipts, your projects and retained backups. Never mix an old source checkout with a newer CCX or silently install a floating latest binary.
