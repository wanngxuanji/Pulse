---
name: pulse-pr-ae-roundtrip
description: Round-trip motion graphics between Adobe Premiere Pro and After Effects via Pulse MCP — match Premiere sequence resolution, frame rate, and playhead timecode in AE, render verified alpha-channel overlays (ProRes 4444 / PNG) or editable .mogrt templates with ae_render_overlay, checkpoint the sequence, place on upper tracks, and verify the final composite.
license: SEE LICENSE IN LICENSE
tags: [pulse, premiere-pro, after-effects, roundtrip, alpha-overlay, mogrt, prores-4444]
---

# Pulse Premiere Pro <-> After Effects Roundtrip

Build motion graphics in Adobe After Effects that match an active Adobe Premiere Pro sequence's exact geometry, frame rate, and timecode, render a verified transparent overlay (`.mov` alpha) or editable `.mogrt` template via `ae_render_overlay`, and composite it back onto the Premiere timeline without overwriting existing edits.

## 1. Read Premiere Sequence Spec & Target Placement

Call `premiere_get_edit_context` (or `premiere_get_live_context`) on `pulse-premiere` before creating anything in After Effects:

- Record exact `sequence.width`, `sequence.height`, and `sequence.frameRate` (preserve fractional rates such as `29.97` vs `30` or `23.976` vs `24`). Note: `premiere_get_edit_context` nests `sequence`, `playheadSec`, `timecode`, and `selectedVideoClips` under `liveContext.*`, whereas `premiere_get_live_context` exposes them at top level.
- Record the insertion point (`playheadSec` / `timecode`) and any `selectedVideoClips` span (`startSec`..`endSec`) that determines the overlay duration.
- Inspect `nearbyClips` (or call `premiere_get_timeline_state`) to choose an unoccupied 0-indexed upper video track (`V2` = `trackIndex: 1`, `V3` = `trackIndex: 2`) so the overlay never collides with A-roll or existing B-roll.

## 2. Match After Effects Comp to Premiere Spec

Call `ae_create_comp` on `pulse-ae` using the exact Premiere sequence spec:

- Pass identical `width`, `height`, and `frameRate` — never mix `29.97` with `30 fps`, or `16:9` (`1920x1080`) with `9:16` (`1080x1920`).
- Set `duration` to cover the target clip span or overlay beat window.
- Call `ae_get_live_context` and confirm `projectPath` is non-null (the `.aep` project is saved to disk) before invoking `ae_render_overlay` with video formats (`prores4444_alpha` or `png_alpha`), because `aerender` renders from the saved `.aep` file.

## 3. Build & Visually QA the Motion Graphic in After Effects

- Assemble the overlay in one atomic `ae_batch_execute` call using `$steps[i].*` / `$<id>.*` output chaining and `reviewMotion: true` to catch `off_screen_bounds`, `linear_only_keyframes`, `unison_start_times`, `expression_error`, and `zero_duration_layer` before rendering.
- Keep the composition background transparent — do not add an opaque full-frame solid or backdrop layer unless a full-screen cutaway is intended.
- Verify visual hierarchy and animation curves prior to export with `ae_capture_frame` (`times` contact sheet spanning entrance, peak, settle, and exit) or `ae_capture_clip` (real motion MP4 preview).

## 4. Render Transparent Overlay or Editable MOGRT (`ae_render_overlay`)

- **Default transparent video overlay:** call `ae_render_overlay` with `format: "prores4444_alpha"` (and optional `startSec`/`endSec` work-area trim).
  - If the ProRes 4444 + Alpha output module template is unavailable on the host, Pulse automatically falls back to `png_alpha` (`usedFallbackFormat: true`), and falls back to software rendering (`-mfr OFF`, `usedSoftwareFallback: true`) on GPU OOM when `preferSoftwareFallback: true`.
  - Unless `outputPath` or `outputDir` is specified, Pulse writes to a durable path under `<projectDir>/Pulse_Renders/` (never `os.tmpdir()`) so Premiere project links stay valid across reboots.
  - Inspect the returned metadata before importing: verify `alphaVerified === true` (if `null`, read `warnings[]`, e.g. missing `ffprobe`, before assuming alpha is intact) and confirm returned `width`, `height`, and `fps` match the Premiere sequence.
- **Editable MOGRT alternative:** when Premiere editors need to adjust copy, colors, or sliders directly in Premiere's Essential Graphics panel:
  - Bind controllers first via `ae_essential_graphics` (`add_properties`, `set_template_name`, `rename_controller`, or `list` to verify `controllerCount > 0`) — or pass `essentialProperties` and `templateName` directly to `ae_render_overlay({ format: "mogrt", posterTimeSec })`.
  - Pass `posterTimeSec` pointing to a visible hero frame (e.g. peak title hold) so Pulse patches `thumb.png` atomically inside the `.mogrt` ZIP and avoids a black Premiere browser thumbnail.
  - Mute any reference/background AV layers with `ae_modify_layer({ audioEnabled: false })` before exporting so stray audio is not baked into the `.mogrt`.
  - Never call `ae_render_overlay` inside `ae_batch_execute` (`exportAsMotionGraphicsTemplate` must run outside undo groups).

## 5. Safe Premiere Placement & Final Composite QA

1. **Checkpoint first:** call `premiere_checkpoint_sequence` (`action: "create"`) to snapshot the active sequence into `_Pulse_Backups` while keeping the editor's active sequence focused.
2. **Place on upper track at exact `playheadSec`:**
   - **For `.mov` alpha overlays:** call `premiere_import_media` with `files: [outputPath]` and `targetBinPath: "AE_Overlays"`, then call `premiere_place_clips` with `items: [{ projectItemNodeId, mediaType: "video", trackIndex: 1, timeSec: playheadSec }]` (using 0-indexed track indices: `V2` = `1`, `V3` = `2`).
   - **For `.mogrt` templates:** call `premiere_place_mogrt` with `mogrtPath`, `timeSec: playheadSec`, `videoTrackOffset` for the upper track, and `textParams` / `params` for Essential Graphics text and control updates. Check `updatedParams`, `availableControls`, and `warnings`.
3. **Verify final composite:** call `premiere_capture_frame` (entrance, peak, exit timestamps) or `premiere_capture_clip` on the placed window to confirm clean alpha edges (no black/opaque background box), accurate alignment over underlying footage, safe-zone compliance, and zero unintended black frames.
