---
name: pulse-premiere-coeditor
description: Co-edit directly inside a live Adobe Premiere Pro project with Pulse MCP — inspect playhead and selection context, discover installed effects/transitions/MOGRTs/LUTs, inspect clip effects, place MOGRTs, run atomic batch edits, verify frames visually, and mix EditAtlas/local SFX with linear dB gain scaling.
license: MIT
tags: [pulse, premiere-pro, co-editor, mogrt, sfx, mixing, batch]
---

# Pulse Premiere Co-Editor

Work alongside a human editor inside an open Adobe Premiere Pro sequence without overwriting their timeline intent. Always read live context first, discover installed host assets before referencing effect/transition/MOGRT names, batch mutations safely, and verify visually.

## 1. Observe Live Editor Context First

Before making any timeline change, call read-only discovery tools:

1. `premiere_get_live_context` — read the active sequence summary (`width`, `height`, `frameRate`, `durationSec`), current `playheadSec`/`timecode`, `selectedVideoClips`, `selectedAudioClips`, and `undoStackIndex`.
2. `premiere_get_timeline_state` — inspect all video/audio tracks, clip boundaries, muted/locked flags, and markers so you never collide with occupied dialogue or music tracks.
3. `premiere_list_installed_assets` — discover exact installed QE `video_effect`, `audio_effect`, `video_transition`, `audio_transition`, plus local `.mogrt` templates (including Essential Graphics control names), `.cube` LUTs, and `.prfpset` presets. Never guess effect or transition names.
4. `premiere_inspect_clip_effects` — read applied components (`displayName`, `matchName`) and live parameter values on selected or target clips before adjusting Lumetri, blur, transform, or audio effects.

## 2. Protect the Timeline with Checkpoints & Batch Execution

- Before multi-step edits, either call `premiere_checkpoint_sequence` (`action: "create"`) or enable `autoCheckpoint: true` on `premiere_batch_execute`.
- Group related mutations (markers, razor splits, clip placement, motion/volume updates, effect applications, MOGRT insertion) into a single `premiere_batch_execute` call (up to 50 steps) with `stopOnError: true` so the host completes the work in one ExtendScript round-trip and returns per-step receipts.
- Never nest `premiere.batch_execute` inside another batch, and keep destructive actions (`edit_clips` with `action: "remove"`, `manage_tracks` with `action: "delete"`, `checkpoint_sequence` with `action: "undo"`) intentional and explicitly confirmed.

## 3. Place MOGRTs & Essential Graphics Cleanly

1. Query available `.mogrt` files and their exposed controls with `premiere_list_installed_assets` (`kinds: ["mogrt"]`, `includeMogrtControls: true`).
2. Place titles, lower thirds, or callouts on a dedicated upper video track (`videoTrackOffset` above primary footage) using `premiere_place_mogrt` with exact control names in `textParams` and `params`.
3. Inspect the returned `updatedParams`, `availableControls`, and `warnings` to confirm every requested text/control field bound cleanly.

## 4. Layer SFX on Free Audio Tracks & Mix in dB

1. Find royalty-free / local sound effects with `media_search_sfx` (`allowedLicenses: ["LOCAL", "CC0", "CC-BY"]`). Pass `downloadItemId` and `targetDir` when fetching a remote CC0/CC-BY asset into the project's local SFX bin.
2. Import downloaded SFX files via `premiere_import_media` into a dedicated bin (e.g. `SFX`).
3. Choose an unoccupied audio track (for example `A3`/`A4`, strictly separate from `A1` dialogue and `A2` music bed) — add one with `premiere_manage_tracks` (`action: "add"`, `mediaType: "audio"`) if needed.
4. Place SFX hits at transition/cut timestamps via `premiere_place_clips` (`mediaType: "audio"`).
5. Mix loudness using `premiere_set_clip_motion` with `volumeDb` (and `volumeDb` keyframes for smooth ducking). Pulse converts `volumeDb` using Premiere's linear amplitude scaling (`10^(dB / 20)`):
   - Dialogue target: ~`-14` to `-16 LUFS` (keep peaks below `-1 dBTP`).
   - Background music under speech: duck to `-18` to `-24 dB` relative to dialogue, ramping smoothly over `0.25–0.5s`.
   - Whooshes / UI clicks / transition accents: typically `-8` to `-14 dB` so they punctuate cuts without clipping.
6. Run `media_analyze_loudness` on rendered mixes to confirm no clipping (`isClipping: false`).

## 5. Visual Verification Loop

After placing graphics, grading, or re-timing cuts:

- Call `premiere_capture_frame` at key timestamps (title peak, transition seam, B-roll entrance) to inspect the rendered opaque PNG directly.
- Check framing, text legibility, safe margins, and unintended black frames before declaring the edit complete.
