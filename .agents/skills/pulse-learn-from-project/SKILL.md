---
name: pulse-learn-from-project
description: Extract deterministic editing or motion-design telemetry from a live Adobe Premiere Pro or After Effects project via Pulse MCP (zero external LLM API keys) and compile it into a reusable project-local SKILL.md and executable JSON recipe.
license: SEE LICENSE IN LICENSE
tags: [pulse, learning, project-style, premiere-pro, after-effects, recipe]
---

# Pulse Learn From Project

Turn an existing Premiere Pro sequence or After Effects composition into a reusable, project-local style skill and executable Pulse batch recipe using 100% deterministic local telemetry — no external LLM API keys required.

## 1. Extract Deterministic Telemetry

Pick the host extractor matching the open project:

- **Premiere Pro:** call `premiere_extract_project_style`
  - Pass `sequenceId` (optional; defaults to active sequence).
  - Set `inspectClipEffects: true` (with `maxInspectedClips: 10–25`) when you want exact effect `matchName`s and component stacks instead of display names alone.
  - Optionally call `premiere_list_installed_assets` to map observed effects/MOGRTs to installed host assets, and `premiere_capture_frame` on 2–3 representative timestamps to observe color palette, typography, and framing.
- **After Effects:** call `ae_extract_project_style`
  - Pass `compId` or `compName` (optional; defaults to active comp).
  - Set `inspectLayerProperties: true` (with `maxInspectedLayers: 10–25`, `maxDepth: 4`) to count expressions, keyframed properties, and inspect effect parade names.
  - Optionally call `ae_capture_frame` with `times: [...]` (contact sheet) to inspect visual hierarchy and motion arc.

## 2. Analyze the Extracted `ProjectStyleTelemetry`

Interpret the returned JSON strictly from measured evidence (never invent metrics):

- **Format & Canvas:** `resolution.width`, `resolution.height`, `resolution.frameRate`, `durationSec`.
- **Editorial Pacing (Premiere):**
  - `pacing.averageShotLengthSec` & `pacing.medianShotLengthSec` — distinguish rapid-cut short-form (`< 2.0s` ASL) from talking-head (`2.5–5.0s`) or documentary (`> 6.0s`).
  - `pacing.minShotLengthSec` / `pacing.maxShotLengthSec` — pacing contrast range.
  - `pacing.cutsPerMinute`, `pacing.markerCount`, `pacing.markersPerMinute` — beat/chapter marker density.
  - `tracks.videoTrackCount` / `tracks.audioTrackCount` — layering conventions (e.g., V1 A-roll, V2 B-roll, V3 MOGRTs; A1 dialogue, A2 music, A3 SFX).
- **Composition Craft (After Effects):**
  - `composition.compCount`, `composition.layerCount`, `composition.layerTypes` — ratio of `TextLayer`, `ShapeLayer`, `AVLayer`, `CameraLayer`, adjustment layers, and precomps.
  - `composition.expressionCount` & `composition.keyframedPropertyCount` — animation density and procedural rigor.
- **Signature Effects (`effectFrequencies`):**
  - Top recurring effects sorted by count (with `matchName` when available) — forms the project's repeatable look/polish stack.
- **Caveats (`warnings`):** carry forward any pagination or empty-track warnings transparently.

## 3. Compile Reusable Project-Local Artifacts

Write the learned style strictly inside the user's workspace (never into global user agent folders unless explicitly requested):

1. **Project Skill (`./.agents/skills/<style-slug>/SKILL.md`):**
   - YAML frontmatter with `name`, `description`, `license` (project license), and `tags`.
   - Concrete numeric guardrails derived from the telemetry: target resolution/fps, ASL range, cuts/min, track layout, signature effect stack, and QA checkpoints.
2. **Executable Batch Recipe (`./.agents/skills/<style-slug>/recipe.json`):**
   - Parameterized `premiere_batch_execute` or `ae_batch_execute` step template using exact `matchName`s discovered in the project so future edits replay the look cleanly in one call.

## 4. Validate Before Saving

- Confirm every effect/MOGRT referenced in the recipe exists in `premiere_list_installed_assets` or `ae_list_effects`.
- Never fabricate timestamps, font names, or LUT paths that were not observed in telemetry or live project state.
