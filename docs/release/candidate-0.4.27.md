# Local candidate 0.4.27

This unpublished build prepares the bridge for Premiere 27.1. It adds three [named editing tools](../editing-tools.md) and extends four. The server lists 94 tools, 34 of them read-only.

- New: `set_clip_speed`, `create_layer_item`, `save_effect_preset`.
- Extended on 27.1: `split_clips` and `cut_ranges` use the native razor; `set_track` sets lock and targeting; `list_tracks` shows both.

The contracts come from Adobe's `premierepro-types` 27.1.0-beta.68, published on 2026-12-17. The released reference in `data/adobe-api.json` stays at its pinned version, so the generic `premiere_api_*` tools do not offer these members yet.

The optional [combined server](../after-effects.md) adds the tools of a separate After Effects bridge. It does not change the plugin or the Premiere-only server.

On versions before 27.1 the new commands and the new `set_track` fields return `UNSUPPORTED_HOST` before any edit. Splitting works there as in 0.4.26.

## Verification

Automated tests, type check and build pass. The new commands were tested only against an in-memory host with the beta signatures. Nothing here has been run in Premiere 27.1.

Check on a disposable project when 27.1 is available: the unit of the speed value, clip length after a speed change, ripple on other tracks, linked sound, reverse with a changed speed, the razor on linked and locked tracks, where new layer items appear, and whether a saved preset imports. Repeat the type comparison with the release version of 27.1 first.
