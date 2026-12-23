# Release verification and maintenance

The current preview is [v0.4.18](https://github.com/ywdagency/premiere-mcp-bridge/releases/tag/v0.4.18). It brings the full Premiere MCP command set to the Codex chat in the Premiere panel on macOS. See [verification](candidate-0.4.18.md).

## Evidence

| Report | Verified scope |
| --- | --- |
| [0.4.27](candidate-0.4.27.md) | Unpublished: clip speed, native razor, track lock, layers and effect presets for Premiere 27.1; fixture tests only |
| [0.4.26](candidate-0.4.26.md) | Unpublished: pauses, sync, speech, effect copying, fades, source media and export checks |
| [0.4.25](candidate-0.4.25.md) | Unpublished: direct edits of original sequences, status-only panel, no chat or update check |
| [0.4.24](candidate-0.4.24.md) | Unpublished: animated subtitles and clip animation |
| [0.4.23](candidate-0.4.23.md) | Unpublished: named editing tools |
| [0.4.22](candidate-0.4.22.md) | Unpublished: file access follows the open project folder |
| [0.4.21](candidate-0.4.21.md) | Unpublished backup reference verification follow-up |
| [0.4.20](candidate-0.4.20.md) | Unpublished local build for chat backup reuse, cleanup and operation journal isolation |
| [0.4.18](candidate-0.4.18.md) | Codex tool parity, transcript-to-cut workflow, effects, markers and Final Cut Pro XML export |
| [0.4.16](candidate-0.4.16.md) | Exact installer/runtime on macOS, same-project Codex chat, live streaming, Stop, Retry and history restoration |
| [0.4.6](candidate-0.4.6.md) | Exact installer/runtime/grant, partial render pilot; successful alpha and replacement/restoration unverified |
| [0.4.4](candidate-0.4.4.md) | Combined installer/source/runtime, retained grant, bin creation and existing-item moves; 0.4.3 scope checks retained |
| [0.4.2](candidate-0.4.2.md) | Eight-file installer, native activation, retained grant and basic panel controls; browser/fixture interaction tests |
| [0.3.12](candidate-0.3.12.md) | Local automated/package checks; Windows experimental and no native 0.3.12 regression |
| [0.3.11](candidate-0.3.11.md) | Exact installer/source/installed payload, native connection, restored grant and update check |
| [0.3.10](candidate-0.3.10.md) | Persistent folder approval, bundled lifecycle/upgrade tests, installation and real runtime/restored-grant reads |
| [0.3.8](native-check-0.3.8.md) | Maximum-size batch, denial/recovery, backups, edits, markers, effects/keyframes, explicit source authorization/revocation and readable interchange outputs |
| [0.3.7](native-check-0.3.7.md) | Synthetic creation/import/edit, saves, lifecycle and interchange checks; batch defect that prompted 0.3.8 |
| [0.3.6](native-check-0.3.6.md) | Exact installer/runtime identity and bounded native read/time checks |
| [Fresh-checkout/disclosure review](final-review-0.3.8.md) | Versioned installation, package/privacy and client evidence, with explicit pristine-machine limits |

Use [per-member observations](../live-verification-26.5.md), the pinned matrix and the [live test plan](../live-test-plan.md) for deeper coverage. Fixture, catalog, runtime-presence and successful native behavior are different evidence. These reports do not certify every API member, client, platform or visual/audio result.

## Prepare a reviewed build

```sh
npm ci
npm test
node scripts/stage-release.mjs
npm pack --dry-run --json
```

The staging helper checks source/build version identity and copies exactly the current allowlisted plugin/runtime/license/asset files into a new versioned snapshot. It refuses to overwrite an existing stage. Package that staged manifest with Adobe's supported UDT packaging implementation; keep proprietary packager files outside the repository/package. Validate the resulting CCX and trusted SHA-256 through onboard before explicit installation. The CCX installs only the plugin; the source provides the Node server and client setup. Follow [INSTALL.md](../../INSTALL.md) and [installation](../installation.md).

Preserve the plugin ID, saved token storage and durable receipts during updates; never uninstall or delete plugin data as a shortcut. Confirm the executing version through doctor after owner-controlled activation. Do not use an owner's working timeline as an installation test. Record native tests only on an explicitly authorized disposable fixture, retaining backups and exact-UUID recovery.

## Publish only when authorized

Use the [publication procedure](publish-checklist.md) for source/tag/asset identity, privacy review, anonymous downloads and remote settings. A local code change or successful check does not authorize a public release. Respect the owner's current Actions restrictions; skipped/disabled checks are not passing CI. Internal task logs, superseded preparation notes and promotional drafts are kept outside the tracked documentation. Git retains their history.
