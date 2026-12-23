# Local candidate 0.4.25

This unpublished build simplifies the bridge by owner decision.

- Every sequence and project item in the open project can be edited directly. Working copies, backup checks, `authorize_sequence` and `revoke_sequence_authorization` are removed. `delete_working_sequence` is now `delete_sequence`.
- The panel is one status line. Launch, Stop and Reload stay in the plugin menu.
- The in-panel chat, its background companion and the update check are removed, with the network and browser-launch permissions.
- `get_sequence_settings` returns null for unset In/Out points.

Exact project IDs, clip preconditions, one-time operation receipts, the project-folder file limit and no implicit saves are unchanged.

## Verification

Automated tests, type check and build pass against an in-memory host. Live in Premiere 27.0.1 on macOS: doctor reported version 0.4.25 with no missing commands; reads of tracks, sequence settings (unset In/Out now null), clips and markers worked; one marker was added, read back and removed on the original sequence. Clip edits have no live run yet.
