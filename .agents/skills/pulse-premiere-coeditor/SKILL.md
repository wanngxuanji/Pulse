---
name: pulse-premiere-coeditor
description: Co-edit directly inside a live Adobe Premiere Pro project with Pulse MCP — inspect playhead and selection context, edit the active sequence in place with silent _Pulse_Backups checkpoints, discover installed effects/transitions/MOGRTs/LUTs, inspect clip effects, place MOGRTs, run atomic batch edits, verify motion/audio via premiere_capture_clip and premiere_capture_frame, and mix EditAtlas/local SFX with linear dB gain scaling.
license: SEE LICENSE IN LICENSE
tags: [pulse, premiere-pro, co-editor, mogrt, sfx, mixing, batch, video-vision]
---

# Pulse Premiere Co-Editor

Work alongside a human editor inside an open Adobe Premiere Pro sequence without overwriting their timeline intent. Always read live context first, edit the active sequence in place with silent `_Pulse_Backups` checkpoints, discover installed host assets before referencing effect/transition/MOGRT names, batch mutations safely, and verify visually and aurally.

## 1. Observe Live Editor Context First

Before making any timeline change, call read-only discovery tools:

1. `premiere_get_live_context` — read the active sequence summary (`width`, `height`, `frameRate`, `durationSec`), current `playheadSec`/`timecode`, `selectedVideoClips`, `selectedAudioClips`, and `undoStackIndex`.
2. `premiere_get_timeline_state` — inspect all video/audio tracks, clip boundaries, muted/locked flags, and markers so you never collide with occupied dialogue or music tracks.
3. `premiere_list_installed_assets` — discover exact installed QE `video_effect`, `audio_effect`, `video_transition`, `audio_transition`, plus local `.mogrt` templates (including Essential Graphics control names), `.cube` LUTs, and `.prfpset` presets. Never guess effect or transition names.
4. `premiere_inspect_clip_effects` — read applied components (`displayName`, `matchName`) and live parameter values on selected or target clips before adjusting Lumetri, blur, transform, or audio effects.

## 2. Edit In Place with Silent `_Pulse_Backups` Checkpoints & Batch Execution

- **Edit the active sequence in place — take a silent `_Pulse_Backups` checkpoint before multi-step changes; NEVER clone or switch to a new sequence unless the user asks.**
- Before multi-step edits, either call `premiere_checkpoint_sequence` (`action: "create"`, optionally setting `backupBinName` — default `"_Pulse_Backups"` — and `maxBackups` — default `10`) or enable `autoCheckpoint: true` on `premiere_batch_execute`. Pulse clones a safety snapshot into `/_Pulse_Backups`, auto-prunes old checkpoints beyond `maxBackups`, and immediately re-activates the editor's active sequence so their focus never jumps away.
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
5. Mix loudness using `premiere_set_clip_motion` with `volumeDb` (and `volumeDb` keyframes) or automate speech-aware music ducking with `premiere_duck_music`:
   - Pulse converts `volumeDb` to Premiere's `Volume > Level` amplitude scale via `10^((dB - 15) / 20)` clamped to `[0, 1]` (with `<= -96 dB` mapped to `0`, and `0 dB` equal to `~0.17782794` unity level):
     - Dialogue target: ~`-14` to `-16 LUFS` (keep peaks below `-1 dBTP`).
     - Background music under speech: duck to `-18` to `-24 dB` relative to dialogue, ramping smoothly over `0.25–0.5s`.
     - Whooshes / UI clicks / transition accents: typically `-8` to `-14 dB` so they punctuate cuts without clipping.
   - **`premiere_duck_music` (speech-aware music ducking):** Pass `musicTarget` (`mediaType: "audio"`) plus either explicit `speechRegions` (`startSec`/`endSec`) or `dialogueMediaPath` (analyzed locally via `media_detect_silences` with `silenceThresholdDb`/`silenceMinDurationSec` and `speechOffsetSec`). Tune `normalDb`, `duckDb`, `attackSec`, `holdBeforeSec`, `holdAfterSec`, `releaseSec`, `mergeGapSec`, `minSpeechDurationSec`, and `interpolation` (`linear`, `bezier`, `hold`). Keyframes are automatically clamped to the music clip's `[startTicks, endTicks]` boundaries and mapped to clip-relative `timeOffsetSec`. Always pass `dryRun: true` first when previewing keyframes before mutating the sequence.
6. Run `media_analyze_loudness` on rendered mixes to confirm no clipping (`isClipping: false`).

## 5. Visual & Audio Verification Loop

After placing graphics, grading, re-timing cuts, or mixing SFX:

- **Short video+audio verification (`premiere_capture_clip`)**: Call `premiere_capture_clip` on the edited window (`startSec`/`endSec` or current playhead + `durationSec` up to `30s`) to verify motion pacing, transition smoothness, and SFX/dialogue audio sync.
  - On `mode: "mp4"`, inspect both the returned `clipPath` (`.mp4` video + audio, playable directly with `read_file` in multimodal agents), the optional FFmpeg `qa` summary (`hasBlackFrames`, `isClipping`, `integratedLufs`, `truePeakDbtp`), and the attached opaque PNG `filmstrip` contact sheet.
  - When no H.264 `.epr` preset is installed or direct export fails (`allowFilmstripFallback: true`), `premiere_capture_clip` restores the sequence's original In/Out points, deletes any partial `.mp4`, and degrades cleanly to `mode: "filmstrip_fallback"` with a stitched opaque PNG filmstrip.
- **Single-frame inspection (`premiere_capture_frame`)**: Call `premiere_capture_frame` at key timestamps (title peak, transition seam, B-roll entrance) to inspect high-resolution opaque PNGs for framing, text legibility, safe margins, and unintended black frames before declaring the edit complete.
