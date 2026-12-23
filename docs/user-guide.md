# Use Premiere MCP Bridge

The plugin connects Premiere to a local AI client. You give the client a task in ordinary language; the client discovers MCP tools and calls them. The Premiere panel shows one status line. All conversation happens in your AI client.

## Install and make the first connection

Follow [installation](installation.md) for the exact reviewed version. You need macOS, Node.js 22+, Creative Cloud Desktop, Premiere and a local MCP-capable client. Adobe and the AI client have their own accounts/licensing. The published preview was natively checked on Premiere 26.5. The 0.4.25 and 0.4.26 candidates were read-checked on Premiere 27.0.1 on macOS. Other configurations are not collectively verified.

Install the matching CCX through the documented CLI, enable Premiere Developer Mode, then open Window → UXP Plugins → Premiere MCP Bridge. Open/trust the source clone in Codex and reconnect its MCP process; other clients merge the JSON described in [client setup](clients.md). The server runs on the same computer and user account as Premiere. No bridge URL, API key or connection folder is needed.

Start with the documented --read-only installation/configuration. After opening the panel, run npm run doctor from that clone. A passing doctor confirms executing version and connection, not every editing operation.

Example first prompt:

> Check the bridge and Premiere versions, then tell me whether a project and active sequence are open. Do not edit, activate, export or save anything.

Example inspection prompt:

> Read the active sequence and its clips, including every required page. Summarize the tracks and exact timeline positions. Do not request media paths or change the timeline.

## Panel and client controls

| Control | What it does |
| --- | --- |
| Panel status | Connected, Reading project, Editing, Waiting for agent, or Stopped. |
| Stop in the plugin menu | Blocks bridge access. |
| Launch in the plugin menu | Resumes the plugin transport with editing available. It does not launch Premiere or the AI client. |
| Reload in the plugin menu | Restarts transport and preserves handles, jobs and receipts. It does not load newly installed JavaScript or refresh the client's tool list. |
| Reconnect/restart MCP in the client | Starts the client's server process again and refreshes tools/configuration. |
| npm run doctor | Reads the executing version and basic project context. A version mismatch means setup is unfinished. |

Connected means the plugin transport is ready; it does not prove that a particular agent is connected. After a CCX upgrade, an older loaded JavaScript runtime may need a normal owner-controlled Premiere quit/reopen. Save work yourself before restarting. See [troubleshooting](troubleshooting.md).

## Enable an editing workflow

An inspection-only server omits write tools. When ready to edit, run npm run setup from the same clone and reconnect the client; no plugin reinstall is needed to change this client mode. Return to inspection-only with npm run setup -- --read-only and reconnect again. Other client generators accept the same flag and return configuration for manual merge.

Name the intended sequence and describe the result. Edits apply directly to the sequence you name, including an original. The bridge makes no copies or backups and asks for no per-sequence permission. Use Premiere's Undo to take a change back. Do not edit the same project concurrently with the agent; a context-change rejection is a reason to inspect current state, not restore an old snapshot.

Example editing prompt, to submit only when you intend an edit:

> In the active sequence, move the first video clip and its corresponding audio one frame later, preserving their alignment and source ranges. Verify the result. Do not save the project.

Move/trim convenience tools affect one track item at a time and do not automatically synchronize linked A/V or ripple other clips. The agent must inspect and handle all intended counterparts. Broader native actions have their own documented semantics.

## Organize an existing project

Agents can use the new project inventory and organization tools to create/rename bins and sort existing materials and sequence items into them. For example:

> Sort this project's existing materials into Footage, Audio, Graphics and Sequences bins. Reuse suitable existing bins. Keep filenames, media links and all timelines unchanged. Do not save the project.

This changes only the Project panel's folder structure. It needs no file access. The agent works in batches of up to 20 actions, checks the actual result and reports any uncompleted batches. Keep manual project reorganization idle during the operation. Each batch has its own Premiere Undo transaction. Use a plugin and MCP server exposing these commands. Preview 0.4.4 has native creation/item-move verification on Premiere 26.5; bin rename, populated-bin moves and Undo remain unverified. See [the report](release/candidate-0.4.4.md).

## Files, saves and exports

File access follows the open project: the root is the folder holding the saved `.prproj`, or its parent when that folder is named `project-files`. There is no folder picker, folder button or saved grant, and the root changes when you switch projects. The agent can check it with premiere_get_file_access and requests the private path only when needed. Commands use paths relative to that folder and still validate each file.

Save the project in its own folder. An unsaved project, or one saved directly on a volume root, in your home folder, Desktop, Documents, Downloads or Movies, gets no file access. Files that live outside the project folder, such as a shared music or intro library, have to be copied into it first.

## If a command fails

If the client has no tools, inspect its configuration/trust and reconnect it. If tools report PLUGIN_NOT_LOADED, check Premiere, the installed panel and Launch. If doctor reports a version mismatch, compare the source/installer/running versions rather than choosing a folder or changing permissions.

After a write timeout, tell the agent to recover the identical request/operation ID and inspect the outcome. A new ID is a new operation and can duplicate work. Do not repeatedly ask it to retry an unknown edit or import. Stale context and unsupported API errors are documented in [troubleshooting](troubleshooting.md).

For a public bug report, include versions, the tool/error code and a synthetic reproduction. Remove personal paths, names, transcripts and raw logs. Security reports use [SECURITY.md](../SECURITY.md), not public issues. The preview's [verification scope](release/final-review-0.3.8.md) is separate from catalog coverage.

## Updates

There is no automatic updater. Choose a reviewed published version, check out its matching source tag, install its dependencies and run the documented onboard validation before --install. Regenerate the client configuration and reconnect after an update or moving the clone. Preserve receipts, and your projects. Never mix an old source checkout with a newer CCX or silently install a floating latest binary.
