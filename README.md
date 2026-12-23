# Premiere MCP Bridge

**Windows support is experimental in v0.4.18.** Platform fixtures pass on macOS; native Windows installation and Premiere behavior are not verified. [Help test Windows](docs/windows.md).

**Give your AI agent a documented connection to Adobe Premiere.** Inspect timelines, work on sequence copies and build creative tools through local MCP—using the agent you choose.

MIT-licensed bridge built by **YWD Agency** for editors, creative technologists and developers connecting AI workflows to desktop production tools. The bridge exposes explicit operations; you direct the edit. It does not choose a story, analyze footage for an automatic montage or replace editorial judgment.

[User guide](docs/user-guide.md) · [Agent workflows](docs/agent-workflows.md) · [Client setup](docs/clients.md) · [Tools](docs/commands.md) · [Native API](docs/native-api.md) · [Troubleshooting](docs/troubleshooting.md) · [Documentation index](INDEX.md)

**Free, MIT-licensed preview 0.4.18.** Chat with a local Codex or Claude Code client in the Premiere panel on macOS. Each saved project restores its selected conversation. Codex can use the full supported bridge toolset inside the panel, read existing transcripts and edit verified sequence copies. Replies stream in the panel, and Stop retains partial text. If another client holds the Codex session, the companion waits and can retry the saved message in place. Node.js 22+ and Premiere 25.6+ are required. Download the [0.4.18 installer and checksum](https://github.com/ywdagency/premiere-mcp-bridge/releases/tag/v0.4.18).

The unpublished 0.4.20 local candidate adds reusable chat working copies, backup settings and a separate operation journal. See the [local verification report](docs/release/candidate-0.4.20.md) and the [0.4.21 backup cleanup follow-up](docs/release/candidate-0.4.21.md). The unpublished [0.4.22 candidate](docs/release/candidate-0.4.22.md) replaces the folder picker with the open project's folder. The unpublished [0.4.23 candidate](docs/release/candidate-0.4.23.md) adds 31 [named editing tools](docs/editing-tools.md). The unpublished [0.4.24 candidate](docs/release/candidate-0.4.24.md) adds animated subtitles from graphic templates and clip animation.

The Codex chat was verified on macOS Apple Silicon with Premiere 26.5. Claude Code requires explicit connection in Settings. See [chat setup](docs/installation.md#enable-project-chat-on-macos), [0.4.18 verification](docs/release/candidate-0.4.18.md) and [prior render coverage](docs/release/candidate-0.4.6.md).

## Easiest start: ask your agent

Paste this into a local Codex, Claude Code or another agent with terminal/file access on the Mac or Windows computer running Premiere:

> Study https://github.com/ywdagency/premiere-mcp-bridge and help me install Premiere MCP Bridge and connect it to this agent. Follow the repository's installation instructions, start in read-only mode, and do not change my edit during setup.

The agent should begin with [INSTALL.md](INSTALL.md) and [AGENTS.md](AGENTS.md), use the published v0.4.18 source/installer, and guide you through Adobe confirmation, opening the panel, client trust and reconnecting. A browser-only/cloud chat without local computer access can explain the steps but cannot start this local bridge. Claude Desktop is also supported through the documented configuration merge.

Prefer to install the plugin yourself? Download the [CCX and SHA-256](https://github.com/ywdagency/premiere-mcp-bridge/releases/tag/v0.4.18), verify the checksum, then double-click the CCX and confirm in Adobe Creative Cloud Desktop. The CCX installs the Premiere plugin; the local MCP server/client still needs the agent-led or [CLI setup](docs/installation.md). You do not need UXP Developer Tools for this route.

## Update with your existing agent

Already connected? Copy this request into the local agent you use with Premiere:

```text
Study https://github.com/ywdagency/premiere-mcp-bridge and update both the Premiere plugin and the local MCP server to preview v0.4.18, following INSTALL.md and docs/installation.md. Preserve my existing MCP server registration, access mode, unrelated client configuration and plugin data. Do not uninstall the plugin, delete its data or revoke its folder approval. Do not change my edit or save/restart Premiere automatically. Guide me through any required Premiere restart and client reconnect, then verify the executing version with doctor and the remembered folder access with premiere_get_file_access. Reuse an existing grant without asking me to select the folder again.
```

The CCX updates the plugin; the matching Node source and client configuration must also be updated. Normal same-ID upgrades retain folder approval, although Adobe can invalidate a saved token. Panel Reload only restarts transport. See [updating an existing installation](docs/installation.md#updating-an-existing-installation) for the exact route and recovery.

## What you can do

Ask the agent to organize the open project into Sequences, Footage, Audio and Graphics bins. It can create destination bins, move existing shared items and organize sequence backups without altering disk files, media names or timeline content. Batches have stale-parent, cycle and name-conflict checks and actual hierarchy readback; no project save is implicit. No sequence backup/authorization or file access is needed for bin organization alone.

The current Node source also searches 806 official Premiere Help articles through the existing `premiere_api_search` (`source: "manual"` or `"all"`) and reads cited passages through `premiere_api_describe`. Default API behavior and tool counts are unchanged. Search uses offline navigation metadata; reading article text contacts Adobe. See [manual reference](docs/manual-reference.md). This Node-only feature needs a client reconnect after updating the source/dependencies, with no UXP reinstall.

Ask an agent to report the active sequence, inspect paginated clips with exact ticks/timecodes, or read existing transcript data where the host supports it. Prepare a named working copy and make deliberate clip, marker, effect or keyframe changes through documented tools. Develop a custom assistant that can discover exact native signatures and probe the installed runtime before calling them.

Timeline mutations default to sequences created or duplicated by this bridge in the current plugin session. With explicit owner instruction, `premiere_authorize_sequence` permits one existing sequence after a verified direct-clone backup, optionally limited to a single video track; `premiere_revoke_sequence_authorization` removes that permission. Retained backups, original-sequence deletion and shared source media stay protected. Project saves, global settings, Source Monitor changes and native export jobs are separate, explicit operations with their own side effects. See [tools and arguments](docs/commands.md).

## Two components, one local connection

The **UXP plugin** runs inside Premiere. The **Node MCP server** is started by your AI client on the same computer and user account. They exchange bounded JSON in the plugin's private local storage; there is no bridge-folder picker, cloud bridge, API key or HTTP listener.

```mermaid
flowchart LR
    Agent[Your AI client] -->|MCP over stdio| Server[Local Node server]
    Server -->|Private file IPC| Plugin[Premiere UXP plugin]
    Plugin -->|Documented APIs| Host[Adobe Premiere]
```

The client receives tool results, which may include project names, clip names and requested transcript text. Its model provider and data policies still apply. A local transport does not make the AI client offline. Read [security and data handling](SECURITY.md).

## Install and connect

The CCX route uses Adobe Creative Cloud's installer; end users do not need UXP
Developer Tools. See [CLI installation](docs/installation.md) and
[first-run agent instructions](INSTALL.md).

Use the exact published source tag and reviewed release assets:

```sh
git clone --branch v0.4.18 https://github.com/ywdagency/premiere-mcp-bridge.git
cd premiere-mcp-bridge
npm ci
npm run onboard -- --release
npm run onboard -- --release --install --read-only
```

Validation does not install or configure anything. Explicit --install invokes Adobe and creates project-local Codex configuration; other clients receive JSON for a controlled merge. Enable Premiere Developer Mode, open Window → UXP Plugins → Premiere MCP Bridge, open/trust this clone in the client and reconnect its MCP process. Then run npm run doctor. It checks the actual executing version/commands; installer registration alone is insufficient.

The downloader uses only the matching published version and checksum, without a floating-latest fallback. Manual CCX installation and agent-assisted client setup are described in [INSTALL.md](INSTALL.md). Windows users should first read the [experimental Windows guide](docs/windows.md). Current package/runtime limits are in the [0.4.18 report](docs/release/candidate-0.4.18.md); the [earlier fresh-checkout review](docs/release/final-review-0.3.8.md) remains historical.

## Development loading with UDT

Install Node.js 22+, Adobe Premiere 25.6+ and Adobe UXP Developer Tools (UDT). Adobe documents Premiere support from UDT 2.2; this project's developer-load shortcut was tested with UDT 2.3.0. Premiere 26.5 is the current native reference host. A working Adobe installation/license is required separately.

```sh
git clone --branch v0.4.18 https://github.com/ywdagency/premiere-mcp-bridge.git
cd premiere-mcp-bridge
npm ci
npm run setup
```

Run commands from the clone. Setup builds the plugin and creates this clone's ignored `.codex/config.toml` with absolute paths. It preserves unrelated Codex server entries, replaces this bridge's prior local registration and does not change global settings. For Claude Desktop, Cursor or VS Code, use [the client guide](docs/clients.md) instead of the default Codex setup.

In Premiere, enable Developer Mode in Preferences → Plugins if needed. In UDT, add this clone's `manifest.json` and select Load. With UDT and Premiere already running, `npm run plugin:load` is an optional development shortcut; manual UDT Load is the fallback. Open **Premiere MCP Bridge** under Window → UXP Plugins once to instantiate it.

Open this clone as a trusted project in Codex, then restart/reconnect its MCP server so the new configuration is read. No connection folder or address is required. For a first successful command, ask:

> Use `premiere_get_capabilities` and `premiere_get_project` with empty arguments. Tell me the host version and whether a project is open. Do not edit, activate, export or save anything.

Success means capabilities report the connected host and project inspection returns the current project or null. If Premiere has no open project, null is expected. You can also run `npm run mcp:smoke -- --metadata-only` for a read-only connection check; keep its raw metadata output private. See [recovery guidance](docs/troubleshooting.md) if tools are missing or time out.

## Running, stopping and file access

The bridge connects automatically when the plugin loads, with editing enabled. **Stop** blocks access; **Launch** resumes it. **Reload** restarts the plugin transport while retaining working-copy ownership, handles, job records and receipts. It does not restart JavaScript or the client's external Node process. Actual UDT/host plugin unload loses session ownership, handles and job registries; it does not cancel native jobs.

File access follows the open project: the root is the folder holding the saved `.prproj`, or its parent when that folder is named `project-files`. There is no folder picker, folder button or saved grant, and the root changes when you switch projects. Adobe asks you to accept full filesystem access when the plugin is installed; the bridge itself only reads and writes inside that derived folder. All tool paths are relative to it, and each one is still checked by both UXP and the local Node broker. Unsaved projects and projects saved directly in a shared location (volume root, home, Desktop, Documents, Downloads, Movies) get no file access; timeline tools keep working. Files outside the project folder, such as a shared music library, have to be copied into it first.

For an inspection-only client configuration, run `npm run setup -- --read-only`. This omits write tools from that Node server even while the plugin runs. Other clients can use the same flag with their generator. See [client permissions](docs/clients.md).

## API coverage and limits

The source server exposes **80 MCP tools** (29 in inspection-only mode): [named editing tools](docs/editing-tools.md), convenience project/sequence/clip operations, searchable reference tools and a typed native adapter. The `get_project_items` / `organize_project` tools add explicit sorting of existing Project-panel materials into bins without disk-file or timeline changes; see the [organization contract and pending native check](docs/commands.md#project-panel-organization). Six project import/lifecycle adapters are exposed; selected native checks and remaining AE/growing-media variants are separately recorded; see the [API expansion matrix and test plan](docs/api-expansion.md). Installed runtimes report their own command list through capabilities. The pinned Adobe DOM catalog covers **73 types and 707 entries**, including 137 constants. Native evidence is recorded separately for Premiere 26.5; installation/lifecycle observations must identify the actual build tested. These counts describe this checkout, not every Premiere version or full behavioral coverage.

Catalog membership, execution policy, native presence and live-tested behavior are different. Search and describe work without Premiere; `premiere_api_probe` checks the running host. The [native API guide](docs/native-api.md) documents opaque handles, locked action batches, project-folder file access, jobs and events. The [live report](docs/live-verification-26.5.md) records what actually ran.

No arbitrary JavaScript, shell, QE, ExtendScript or callback source is accepted. Single-item move/trim tools do not automatically synchronize linked audio/video. Some APIs in current Adobe docs are absent from Premiere 26.5; queued export acceptance is not render completion. See [known limits](docs/troubleshooting.md).

## Develop and contribute

```sh
npm test
npm run build
npm pack --dry-run --json
```

Automated tests cover contracts, ownership guards, real local IPC and MCP SDK stdio with host fixtures; they do not constitute native Premiere checks. See [CONTRIBUTING.md](CONTRIBUTING.md) for the command example, version gates and verification workflow. The [architecture](docs/mcp-bridge.md) covers discovery, receipts and uncertain writes. Installation and this release are Premiere-only.

Native UXP button rendering can vary by host. Release review materials and outstanding gates are in [docs/release](docs/release/README.md).

Bridge code is [MIT licensed](LICENSE); see the [open-source model](OPEN_SOURCE.md) for reuse, contributions and third-party boundaries. The bundled Adobe reference retains its [Apache-2.0 license](data/ADOBE-LICENSE.txt) and [copyright notice](data/ADOBE-COPYRIGHT.txt); see [license boundaries](docs/third-party-notices.md). Adobe Premiere is an Adobe product. Premiere MCP Bridge is an independent YWD Agency project, not an Adobe product or Marketplace listing.
