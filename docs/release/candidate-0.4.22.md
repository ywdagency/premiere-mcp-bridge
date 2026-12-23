# Local candidate 0.4.22

This unpublished build replaces the folder picker with the folder of the open project. A `.prproj` inside `project-files` uses the parent folder. The manifest requests `localFileSystem: fullAccess`; `src/project-root.ts` limits the bridge to the derived folder and refuses unsaved projects, volume roots, the home folder and its standard folders, and cloud-drive roots. `forget_file_access`, the Files button and the saved token are gone.

## Verification

Automated tests and the build pass. The build has not been installed in Premiere: `getEntryWithUrl` on real paths (including spaces and `&`), the fullAccess consent at installation and macOS privacy prompts are unverified.
