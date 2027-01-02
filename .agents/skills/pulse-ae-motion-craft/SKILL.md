---
name: pulse-ae-motion-craft
description: Build studio-grade motion graphics in Adobe After Effects with Pulse MCP — typography-safe text layers, kinetic text animators, vector shapes, precomps, masks and track mattes, spring/bounce easing, atomic batch execution with built-in motion review, and multi-frame contact-sheet inspection.
license: SEE LICENSE IN LICENSE
tags: [pulse, after-effects, motion-graphics, typography, kinetic-text, spring, contact-sheet]
---

# Pulse After Effects Motion Craft

Author crisp, readable, physically grounded motion graphics inside Adobe After Effects using Pulse's pro motion primitives and visual contact-sheet verification loop.

## 1. Establish Composition & Visual Hierarchy

- Inspect live editing context via `ae_get_live_context` (active composition, playhead timecode `HH:MM:SS:FF`, work area start/duration, saved `.aep` `projectPath`, and currently selected layers) before editing in place.
- Inspect the full project via `ae_get_project_state` and `ae_get_comp_detail`, or create a new composition via `ae_create_comp` (`1920x1080` or `1080x1920`, `30` or `60 fps`).
- For deep `.aep` inspection of existing layers, call `ae_get_layer_properties` with `includeKeyframes: true` (bounded by `maxKeyframesPerProperty`), `includeShapePaths: true` (Bezier path vertices/tangents and `TextDocument` typography), and/or `nonDefaultOnly: true`.
- **Video-First Reference Study (Required for Replicating/Learning Existing Comps):** Whenever studying or replicating motion from an existing `.aep` composition (or a local reference video), **never rely on static screenshots or a 4–6 frame contact sheet alone**. Call `ae_capture_clip` first on the target work area to render a real `.mp4` preview and inspect the video directly at high FPS (e.g. `15–24 FPS` for short `1–5s` motion beats, with audio) alongside `ae_get_layer_properties`. Static contact sheets miss speed-graph acceleration, 1-frame flashes, squash-and-stretch impulses, and damped-sine camera shake rigs.
- Check installed plugins/effects with `ae_list_effects` and installed PostScript font names with `ae_list_fonts` (`search`, `family`, `includeSubstitutes`, `offset`/`limit`; AE 24.0+) before applying effects or styling text.
- Separate motion into three layers: **Hero** (primary headline/product subject), **Support** (labels, badges, dividers, cards), and **Atmosphere** (subtle gradient/solid backdrop). Avoid animating everything in unison.

## 2. Layer Creation & Typography Hygiene (`ae_add_layer` + `ae_style_text`)

- Create layers with `ae_add_layer`:
  - **Text layers:** pass `kind: "text"`, `textStyle`, and optional `boxSize` for multi-line paragraph bounds. Pulse applies `NEUTRAL_TEXT` hygiene on creation so inherited AE character panel settings (stray faux bold, huge tracking, giant stroke) never corrupt typography.
  - **Vector shapes:** pass `kind: "shape"` with `shapeSpec` (`rect`, `ellipse`, `star`, `polygon`, `path`, `roundness`, `fillColor`, `strokeColor`, `strokeWidth`).
  - **3D staging:** enable `threeD: true` and add `kind: "camera"` (`focalLength`) and `kind: "light"` (`parallel`, `spot`, `point`, `ambient`) when building depth/parallax scenes.
- Refine typography explicitly with `ae_style_text` (`font`, `fontSize`, `fillColor`, `strokeColor`, `tracking`, `leading`, `justification`, `allCaps`, `baselineShift`), or style specific words/spans with `characterRanges` (`startIndex`/`endIndex` or `substring` + per-range typography overrides on AE 24.3+). Keep body/subtitle contrast clear against the background.

## 3. Layout, Vector Shapes, 3D Staging, Kinetic Text, Masks & Precomposing

- **Auto-layout & bounds (`ae_layout`):**
  - Inspect local/comp bounds with `action: "get_bounds"` (read tier).
  - Recenter anchor points without shifting pixels on screen using `action: "set_anchor"` (`anchorPreset` or `anchorPoint` with `preserveVisualPosition: true` 2D affine compensation).
  - Align (`align_layers` against `comp`, `selection`, `safe_title`, or `safe_action` with `marginPx`), distribute (`distribute_layers` by `gaps` or `centers`), and resize compositions (`resize_comp` with `anchorPin` and `scaleLayers`).
- **Multi-group vector authoring & layer styles (`ae_shape_ops`):**
  - Build complex vector shapes with `add_group` (ordered front-to-back, optional `originCompTopLeft: true` for `[0, 0]` comp top-left coordinates), configure dashes/caps/joins (`set_stroke_style`), convert layers (`create_from_text`, `create_from_vector`), or apply Layer Styles (`apply_layer_style`: `drop_shadow`, `inner_shadow`, `outer_glow`, `inner_glow`, `bevel_emboss`, `satin`, `color_overlay`, `gradient_overlay`, `stroke`).
  - Add any of the 10 shape operators with `add_operator`: `trim_paths`, `repeater`, `round_corners`, `merge_paths`, `offset_paths`, `wiggle_paths`, `wiggle_transform`, `pucker_bloat`, `twist`, `zig_zag`.
  - Gradient vector fills/strokes (`ADBE Vector Grad Colors`) are unscriptable in AE ExtendScript and rejected — use `ae_apply_effect` with `ADBE Ramp` or `ADBE 4ColorGradient` instead.
- **3D cameras, rigs & lights (`ae_scene_3d`):**
  - Inspect 3D state (`inspect_scene`, read tier) and set comp 3D renderer (`set_comp_renderer`: `classic_3d`, `cinema_4d`, `advanced_3d`).
  - Configure cameras (`setup_camera`: `one_node`/`two_node`, `focalLength`/`fovDegrees`/`zoom`, `depthOfField`, `focusOnLayer*`, `lookAtLayer*`), animate moves (`camera_move`: `dolly`, `truck`, `pedestal`, 2-null `orbit`, `rack_focus`, `waypoints` with zeroed spatial tangents, plus optional `handheld` wiggle rig), and stage lights (`setup_light`: `parallel`, `spot`, `point`, `ambient` with shadows and falloff).
- Use `ae_text_animate` for clean kinetic entrances instead of manually splitting letters:
  - Presets: `fade_up`, `slide_in`, `scale_pop`, `tracking_reveal`, `character_offset`, `blur_in`, or `custom`.
  - Tune `basedOn` (`characters`, `characters_excluding_spaces`, `words`, `lines`), `units` (`percentage` default or `index` for exact character/word index ranges), `selectorMode` (`range`, `wiggly`, `expression`), `startTime`, `duration`, and `staggerOverlap`.
  - Enable `clipToBoundsMask: true` for masked baseline reveals where text slides cleanly out of an invisible slot.
- Use `ae_essential_graphics` (`list`, `add_properties`, `rename_controller`, `set_template_name`) whenever building reusable Premiere `.mogrt` templates so controllers are bound programmatically before calling `ae_render_overlay({ format: "mogrt", posterTimeSec })`.
- Mute reference footage layers cleanly with `ae_modify_layer({ audioEnabled: false })` — hiding video (`enabled: false`) leaves AV layer audio active unless `audioEnabled` is toggled off.
- Use `ae_mask_and_matte` to add vector masks (`rect`, `ellipse`, `polygon`, `bezier` with `feather` and `expansion`) or wire `trackMatte` (`alpha`, `alpha_inverted`, `luma`, `luma_inverted`) to a matte layer.
- Group multi-layer cards, lower thirds, or transitions with `ae_precompose` (`moveAllAttributes: true`) so you can animate or mask the group as a single unit.

## 4. Physics Easing & Expressions (`ae_set_property`)

- Never leave motion with raw linear keyframes unless intentional (e.g., constant linear pan/rotation).
- Use `ae_set_property` with:
  - `interp: "bezier"` and intentional `easeIn`/`easeOut` speed + influence (`65–85%` ease-in for snappy landings).
  - `interp: "spring"` or `interp: "bounce"` with `springConfig` (`stiffness`, `damping`, `mass`) for tactile overshoot and settle without brittle manual overshoot keyframes.
  - Enable layer and comp motion blur (`ae_modify_layer` with `motionBlur: true`, `compMotionBlur: true`, `compShutterAngle: 180`) for fast moves.

## 5. Atomic Batch Build + Built-in Motion Review (`ae_batch_execute`)

- Assemble multi-layer scenes inside one `ae_batch_execute` call (up to 50 steps, single atomic undo group).
- Chain step outputs with `$stepId` references (for example `layerIndex: "$title.layer.index"`).
- Set `reviewMotion: true` on `ae_batch_execute` to run Pulse's 14-check deterministic motion critique immediately after the build. Resolve reported findings:
  - `off_screen_bounds` — unparented layer position falls outside composition bounds.
  - `linear_only_keyframes` — mechanical constant-velocity transform keyframes without easing.
  - `unison_start_times` — 3+ enabled layers popping in on the exact same frame; add `40–120ms` stagger.
  - `expression_error` — syntax or property reference error in an expression.
  - `zero_duration_layer` — layer has `outPoint <= inPoint`.
  - `bbox_clipping` — foreground text/shape layer 2D affine bounds clip outside composition edges.
  - `bbox_overlap` — active text layers overlap in comp space (`> 25%` of smaller box area).
  - `small_text` — effective text height falls below readable threshold (`2.2%` of comp short side).
  - `insufficient_read_time` — text visible duration is shorter than `max(0.8s, chars / 15 cps)`.
  - `motion_blur_mismatch` — layer vs. composition motion blur switch inconsistency on animated layers.
  - `layer_flag_left_on` — stray `solo`, `shy`, or `locked` switch left active on a layer.
  - `upscaled_vector_no_collapse` — vector/precomp layer scaled `> 110%` with `collapseTransformation: false`.
  - `dead_air_hold` — static `>= 2.0s` hold with no motion events in a `>= 3.0s` comp.
  - `empty_boundary_frame` — first (`t=0s`) or last frame of the comp has no visible enabled layers.

## 6. Multi-Timestamp Sampling, Motion Clip & Contact-Sheet Vision QA (`ae_sample_comp`, `ae_capture_clip` + `ae_capture_frame`)

- For fast deterministic numerical verification across multiple timestamps without rendering pixels, call `ae_sample_comp` (read tier) with `times` (up to 30 timestamps), optional `layerIndices`, `propertyPaths`, `preExpression`, and `includeBounds: true` to sample values, active state, and 2D affine `compBounds` in one round-trip.

- Never judge motion from a single static frame or a sparse contact sheet alone. Use `ae_capture_clip` (up to `30s`) to render a real preview MP4 via `aerender` (with automatic GPU OOM software fallback `-mfr OFF`, optional FFmpeg black-frame/loudness QA, and a stitched PNG filmstrip contact sheet), then **watch the rendered `.mp4` directly at high FPS** (`12–24 FPS` for short kinetic pieces) to verify real easing curves, 1-frame impacts, overshoot settle, and exit snaps.
  - If the `.aep` project is unsaved or dirty (`projectPath: null` or `projectDirty: true`), `ae_capture_clip` automatically uses in-host Render Queue H.264 preview (`render_preview_clip`, without calling `project.save()`); it only degrades to `mode: "filmstrip_fallback"` (undo-safe stitched PNG contact sheet with explicit `warnings[]`) when Render Queue H.264 / `aerender` is unavailable or fails and `allowFilmstripFallback: true`.
- Use `ae_capture_frame` (`times` up to 9 timestamps, `columns: 3`) specifically for fast **static layout/visual spot checks** (typography clipping, alignment, parent-relative anchor/position bugs, mask edges, color grade, and readability); iterate until both the static frames and full-motion MP4 are clean.
