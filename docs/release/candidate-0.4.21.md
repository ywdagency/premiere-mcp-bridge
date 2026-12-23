# Local candidate 0.4.21

This unpublished local build follows the [0.4.20 native chat check](candidate-0.4.20.md). It resolves native source wrappers through the documented ProjectItem cast before comparing their IDs during backup cleanup. When Premiere cannot establish whether a backup is referenced, the operation preserves the backup and reports the issue in Settings.

## Native check

Adobe UPIA installed the verified 10-file CCX. Doctor confirmed that Premiere loaded 0.4.21 with all commands. A saved test project reopened with the edited WORK and its five synchronized audio and video segments intact.

The Settings preview listed only the superseded backup from the new session. It excluded the current backup and did not include work from the previous session. The confirmed deletion stopped before the native delete because Premiere did not return a source ProjectItem for an audio clip in another timeline. A fresh sequence inventory confirmed that both candidate and current backups were still present. Fixture tests cover confirmed removal and protection for nested or unidentifiable sources. Native removal in this project remains unverified.
