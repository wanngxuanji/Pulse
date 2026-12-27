# Pulse Reference Architecture Notes (M2–M4 Preparation)

> Distilled from read-only architectural analysis of 6 local MIT / Apache-2.0 reference repositories (kept git-ignored in `.ref-repos/`). No third-party source code is copied; this document captures verified Adobe host quirks, FFmpeg safety patterns, and MCP tool-design lessons to inform **Milestone 2** (`@pulse/media-engine` + `apps/pulse-premiere`), **Milestone 3/4** (AE Pro Motion Primitives & Skills), and **Milestone 5** (Packaging).

## Reference Repositories Studied

| Repository                           | License    | Domain Studied                                                                                                                                             |
| :----------------------------------- | :--------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hetpatel-11/Adobe_Premiere_Pro_MCP` | MIT        | Premiere Pro ExtendScript DOM vs QE DOM, tick math, modal traps, progressive discovery                                                                     |
| `leancoderkavy/premiere-pro-mcp`     | MIT        | Premiere CEP/UXP bridges, `$.evalFile` caching, dual panel/headless CEP, sequence checkpoints & guarded undo                                               |
| `ayushozha/AdobePremiereProMCP`      | MIT        | Media engine decomposition (probe, 8 kHz PCM waveform/silence, scene detection, 64 KB fingerprinting, sequence snapshots)                                  |
| `KyaniteLabs/kinocut`                | Apache-2.0 | Hardened FFmpeg execution, Windows filtergraph escaping, atomic stage-verify-publish, rational musical grids, loudness & decode QA                         |
| `dha-aa/ae-motion`                   | MIT        | Pro After Effects primitives (`TextDocument`, Text Animators, AE 23+ `setTrackMatte`, closed-form springs, `review_motion` linter, `batch`, `aerender` QA) |
| `DaxPerera/after-effects-mcp`        | MIT        | Baseline AE ExtendScript bridge pitfalls (polling latency, loose schemas)                                                                                  |

---

## 1. Premiere Pro 2025/2026 CEP 12 & QE DOM Lessons (Milestone 2)

### 1.1 CEP Bridge & ES3 Runtime Hardening

- **Keep Pulse's Encrypted Loopback WebSocket Architecture**, and enforce strict single-flight FIFO serialization around `csInterface.evalScript` (already built in `@pulse/security` `runSerialized`):
  - **Never release the `evalScript` busy lock on JS timeout.** Calling a second `evalScript()` while a prior native PlugPlug callback is still pending can permanently wedge CEP until Premiere restarts.
  - **Defer Node.js I/O out of the `evalScript` callback** via `setTimeout(..., 0)` so mixed-context Node I/O never stalls Adobe's PlugPlug bridge.
- **Load ES3 Host Helpers Once via `$.evalFile()`:** Do not inline large helper preludes on every `evalScript` call (observed to cause `InternalError: Stack overrun` → opaque `EvalScript error.` in long-lived Premiere sessions). Write a versioned `.jsx` file once and guard re-evaluation with a hash check.
- **Dual Visible Panel + Headless Extension (`manifest.xml`):** Closing the last project in Premiere unloads workspace `<Type>Panel</Type>` extensions. Declaring a companion `<Type>Custom</Type>` (`<AutoVisible>false</AutoVisible>`, `<StartOn><Event>applicationActivate</Event></StartOn>`) extension preserves bridge continuity across project close/open cycles (worth evaluating for M2/M5).
- **ES3 Serialization Hygiene:** Premiere ExtendScript ships no native `JSON`. Escape control chars `< 0x20` plus `U+2028` / `U+2029` (valid JSON, fatal JS line terminators in ES3), reject NUL (`\u0000`) bytes before building scripts (Premiere silently truncates at NUL and reports success), and wrap DOM property reads in `try/catch`.

### 1.2 Official DOM vs Undocumented QE DOM Matrix

| Capability                                                                                     | Surface                          | Critical Implementation Rules                                                                                                                                                                                                                                                                                                                                                                                                    |
| :--------------------------------------------------------------------------------------------- | :------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project, bins, media import, sequence settings, clone, markers, clip placement/trim, keyframes | **Official DOM**                 | Non-interactive sequence creation via `newSequence(name, presetPath)` or `createNewSequenceFromClips` / `seq.clone()`. Keyframe times are **source media time** (`clip.inPoint + offset`), and Motion `Position` is normalized `0..1`.                                                                                                                                                                                           |
| Razor / split clip                                                                             | **QE DOM**                       | `app.enableQE(); qeTrack.razor(tcString)` using `HH:MM:SS:FF` from the clip's own sequence timebase.                                                                                                                                                                                                                                                                                                                             |
| Add / delete tracks                                                                            | **DOM + QE**                     | Try `seq.insertVideoTrackAt` / `insertAudioTrackAt` and verify `numTracks` changed; fall back to `qeSeq.addTracks(...)`. Track deletion is QE-only (`removeVideoTrack` / `removeAudioTrack`).                                                                                                                                                                                                                                    |
| Apply effects & transitions                                                                    | **QE DOM (apply), DOM (verify)** | Probe `qe.project.getVideoEffectByName(name)` **directly first** (`getVideoEffectList()` can return empty in Premiere 26!), apply via `qeClip.addVideoEffect(eff)`, and verify via DOM `clip.components.numItems`. Support locale/diacritic name folding (`Motion`/`Mouvement`). Note: Premiere has no script API to remove an applied effect (transitions can be removed via DOM `track.transitions[i].remove`).                |
| Frame capture (`premiere_capture_frame`)                                                       | **QE DOM**                       | Use `qeSeq.exportFramePNG(hhmmssff, dotFreePathStem)`. **Four mandatory guards:** (1) pass `HH:MM:SS:FF`, never raw seconds; (2) pass a **dot-free temp stem** because QE truncates filenames at the first dot and appends `.png`; (3) verify disk file existence/size/mtime (never trust return value); (4) QE writes **straight RGBA alpha** — composite over black in Node before returning preview or running visual checks. |
| Caption tracks                                                                                 | **Official DOM (create only)**   | `seq.createCaptionTrack(projectItem, startSec)` works for `.srt` (omit arg 3 or pass integer `Sequence.CAPTION_FORMAT_*`). CEP DOM cannot reliably read back cue text or delete caption tracks — parse `.srt` in `@pulse/media-engine` and document host capability honestly.                                                                                                                                                    |
| Export                                                                                         | **Official DOM + AME**           | Require verified absolute `.epr` preset path (string names silently fail) and verify AME installation before calling `app.encoder.launchEncoder()`. Scan user AME preset folders to discover `.epr` files.                                                                                                                                                                                                                       |

### 1.3 High-Severity Premiere Pitfalls to Guard Against

1. **No `beginUndoGroup()` in Premiere:** DOM property/marker writes often do not enter Premiere's undo stack, whereas QE ops do. Implement a **two-layer rollback strategy**:
   - **`premiere_checkpoint_sequence`**: `seq.clone()` (locate clone by diffing `sequenceID`s — `clone()` returns a `ProjectItem`, not a `Sequence`!), rename to `[checkpoint] <name> - <label> - <ts>`, verify track/clip counts, and re-activate the original sequence before multi-step/destructive edits.
   - **Guarded `qe.project.undo()`**: Track `qe.project.undoStackIndex()` before/after mutations and refuse undo if the stack moved unexpectedly.
2. **QE vs DOM Clip Index Mismatch:** Never index `qeTrack.getItemAt(domClipIndex)` — QE tracks include gaps and transitions. Filter `String(item.type) === "Clip"` and match by exact `start.ticks`.
3. **Tick Math (`254016000000` ticks/sec) & Span Write Order:** Pass tick strings, snap to `sequence.timebase`, and handle exact NTSC (`24000/1001`, `30000/1001`). Writing `clip.start` does not shift `clip.end` — write `end` first when shifting right, `start` first when shifting left.
4. **Auto-Linked Audio Overwrite:** `videoTrack.overwriteClip()` on A/V media can silently overwrite existing audio tracks; expose a `linkAudio: false` option that cleans up the linked audio clip.
5. **Blocking Modal Dialog Traps:** Reject `.ass`/`.ssa` imports, interactive `import_edl`, modal `createNewSequence`, missing AME launches, and internal `exportAsFinalCutProXML` calls before invoking ExtendScript.
6. **Verify-on-Readback:** Never trust a non-throwing Premiere ExtendScript call — read back clip spans, track counts, component counts, or exported files and return honest verification metadata.

### 1.4 Recommended Core M2 Toolset for `@pulse/premiere-mcp` (16 Tools)

Keep the tool surface focused (avoiding 280-tool LLM context bloat) while batching high-frequency timeline ops into single ExtendScript round-trips:

- **Inspection & Safety (4):** `premiere_health_check`, `premiere_get_project_state`, `premiere_get_timeline_state`, `premiere_checkpoint_sequence` (incl. guarded undo).
- **Media & Sequence Setup (3):** `premiere_import_media`, `premiere_create_sequence`, `premiere_manage_tracks`.
- **Batch-First Timeline Editing (4):** `premiere_place_clips` (batch), `premiere_edit_clips` (trim/move/enable/lift/ripple), `premiere_razor_timeline`, `premiere_set_clip_motion` (batch transform/opacity/volume + keyframes).
- **Effects, Markers & Captions (3):** `premiere_apply_effect_or_transition` (incl. Lumetri LUT helper), `premiere_manage_markers`, `premiere_create_caption_track`.
- **Vision & Export (2):** `premiere_capture_frame` (returns MCP `image` block composited over black), `premiere_export_sequence` (with AME & `.epr` preflight).

---

## 2. `@pulse/media-engine` Architecture & FFmpeg Guardrails (Milestone 2)

### 2.1 Language Stack Decision: Pure TypeScript + Optional Python ML Sidecar

- Reference analysis showed that even polyglot media engines (`AdobePremiereProMCP`'s Rust service) primarily shell out to `ffmpeg`/`ffprobe` and run lightweight 8 kHz `f32le` PCM loops.
- **Decision for Pulse M2:** Implement all deterministic media operations directly in **Node/TypeScript (`packages/media-engine`)** — zero Rust/Go/gRPC operational sprawl:
  - `ffprobe` inspection with stat-keyed cache (`resolvedPath`, `size`, `mtimeMs`, partial 64 KB SHA-256).
  - 8 kHz mono `f32le` PCM waveform/peak/RMS/silence/onset-BPM analysis via Node `Float32Array`.
  - FFmpeg `silencedetect`, `select(scene)`, `loudnorm`, `blackdetect`, `freezedetect`, `signalstats`, thumbnail/contact-sheet & proxy generation.
  - Sequence/comp JSON snapshot store + diff engine keyed by stable clip/layer IDs (not `name|mediaPath`).
- Confine **Python** strictly to an optional lazy sidecar for ML workloads (**`faster-whisper`** word-level ASR, **Silero VAD**, optional **Demucs** stems), degrading cleanly with typed `ERR_DEPENDENCY_MISSING` diagnostics when Python/Whisper is absent.

### 2.2 Mandatory `FfmpegRunner` Safety Invariants (Windows-First)

1. **No Shell Injection / Protocol Lockdown:** Always spawn via argument arrays (`shell: false`), pass `-nostdin` and `-protocol_whitelist file,pipe` (and `format_opts=protocol_whitelist=file\,pipe` inside `movie=`/`amovie=` filters), and reject `NaN`/`Infinity`/non-finite numbers before filter interpolation.
2. **Windows FFmpeg 7.x Filtergraph Path Escaping:** Preserve drive letters via `path.parse` / `splitdrive`; in filtergraph arguments on Windows, emit **unquoted** forward-slash paths with double-escaped colons (`C\\:/dir/subs.ass`), whereas POSIX paths use single-quoted escaping.
3. **Bounded Pipes & Orphan-Proof Cleanup:** Enforce hard stdout/stderr byte ceilings and wall-clock timeouts; terminate the full process tree on abort/timeout (`taskkill /T /F` or Windows Job Object) so `ffmpeg.exe` never leaks.
4. **Atomic Stage-Verify-Publish:**
   - Track all input paths as immutable (reject self-overwrite, symlink escapes, and sensitive system paths).
   - Write outputs to a hidden same-directory temp file, verify before atomic rename (container/stream/duration probe, optional `loudnorm` `-20..-12 LUFS` & `<= -1 dBTP` check, `blackdetect`, and `-v error -xerror -f null -` full-decode check), and guarantee cleanup in `finally`.
5. **Frame-Accurate Cutting & Parity:** Default trims to re-encode (warn explicitly on `stream_copy`), pad odd dimensions (`pad=iw+mod(iw\,2):ih+mod(ih\,2)`), and perform multi-cut silence removal in a single paired `[0:v:0]trim,setpts` + `[0:a:0]atrim,asetpts` → `concat` filtergraph to prevent A/V drift.

### 2.3 Canonical Cross-App Data Contracts (`@pulse/protocol`)

Every `@pulse/media-engine` output should include a provenance envelope (`schemaVersion`, `source: { path, fingerprintSha256_64k, sizeBytes, mtimeMs, durationSec, fps, timebase }`, `warnings[]`) and dual time coordinates (**exact rational/integer `frame` + float `seconds`**) so one analysis feeds both Premiere ticks and AE frames cleanly:

- **`SilenceAnalysis`**: `silenceRegions[]` + pre-computed clamped `keepSegments[]` (`startSec`, `endSec`, `startFrame`, `endFrame`).
- **`BeatGridAnalysis`**: Exact rational musical grid (`bpm`, `fps`, `offsetSec`) + frame-snapped `beats[]` (`nominalSec`, `snappedSec`, `frame`, `residualMs`, `strength`, `isDownbeat`).
- **`SceneAnalysis`**: `cuts[]` (`timestampSec`, `frame`, `confidence`) + closed `shots[]`.
- **`TranscriptResult`**: Strictly monotonic `segments[]` + `words[]` (`word`, `startSec`, `endSec`, `probability`) + explicit `timingAdjustments[]`.
- **`PlanValidationReceipt`**: Dry-run `validatePlan()` gate before multi-cut Premiere/AE mutations returning `{ valid, errors[], warnings[] }`.

---

## 3. After Effects Pro Motion Primitives & QA Upgrades (Milestone 3/4)

To elevate Pulse's AE output from basic keyframing to studio-grade motion graphics (kinetic typography, crisp glitch titles, lower thirds, UI demos, 3D camera moves) without bloating to 80 overlapping tools:

### 3.1 High-Impact Upgrades to 4 Existing M1 AE Tools (Zero Extra Tool Count)

1. **`ae_add_layer`:** Support `camera`, `light`, `precomp`, `footage`; reset AE's sticky Character-panel state (`NEUTRAL_TEXT`) on every new text layer before applying optional `textStyle` (`boxSize` via `addBoxText`); support vector `shape` specs (rect/ellipse/star/bezier + fill/stroke/dashes + `fitTo` `sourceRectAtTime` auto-box) and initial `position`/`anchor`/`inPoint`/`outPoint`/`threeD`.
2. **`ae_set_property`:** Allow 1-based numeric indices in `propertyPath` (for masks, text animators, vector groups); support `interp: "linear" | "bezier" | "hold" | "spring" | "bounce"` (using closed-form deterministic spring/bounce expressions tracked by key time so layers can spring-in and ease-out); validate effect dropdown names with AE `isSeparator` (`"(-"`) guard; return immediate `expressionError` readback.
3. **`ae_apply_effect`:** Accept inline `params` (rolling back `.remove()` if any param fails), `.ffx` presets (`applyPreset`), `action: "add" | "set" | "enable" | "disable" | "remove"`, and auto-disable `Repeat Edge Pixels` on sub-frame `ADBE Gaussian Blur 2`.
4. **`ae_capture_frame`:** Accept `times: number[]` (up to 9 frames tiled into one compact contact-sheet PNG), force **`alpha = 255`** on comp background pixels so dark comps never wash out, and **stop lowering `comp.resolutionFactor`** (which injects 2 stray undo steps outside `beginUndoGroup` and breaks `ae_undo_last` — downsample in Node instead!).

### 3.2 Recommended ~11–13 New High-Leverage AE Tools (Total ~22–24 Tools)

- **Comp & Layer Lifecycle:** `ae_set_comp` (`motionBlur` + `shutterAngle`, `bgColor`, `frameBlending`, `workArea`), `ae_modify_layer` (`blendMode`, `motionBlur`, `threeD`, `parent`, `separateDimensions`, `in`/`out` via safe `setIn` helper, `reorder`, `duplicate`, `delete`, `bicubic` sampling), `ae_precompose` (critical for glitch RGB channel splits & displacement maps).
- **Typography & Kinetic Text:** `ae_style_text` (full `TextDocument`, `autoLeading = false` before `leading`, `applyStroke = true`, AE 24.3+ `characterRange` partial highlighting, AE 24.0+ `app.fonts` font search/validation), `ae_text_animate` (`ADBE Text Expressible Selector` per-char/word/line reveals + optional `sourceRectAtTime` baseline clip mask + raw animator/character-offset support).
- **Masks, Mattes & Shapes:** `ae_mask_and_matte` (rect/ellipse/polygon/bezier masks + AE 23+ `setTrackMatte` with 3D+LayerStyle warning), `ae_shape_ops` (Trim Paths, Repeater, Round Corners, Create Shapes from Text `3781`, Layer Styles `9000`–`9008`), `ae_layout` (`sourceRectAtTime` anchor centering & multi-layer alignment preserving keyframes).
- **Choreography, 3D & Execution:** `ae_animate_preset` (`fade`/`pop`/`slide`/`spin`/`stagger`/transitions with `snappy`/`spring`/`bounce` curves), `ae_scene_3d` (camera lens/DOF, dolly/orbit/rack-focus/straight-tangent paths, handheld shake, lights & material options), `ae_batch` (multi-step execution with `$step.id` references & precheck), `ae_review_motion` (zero-token ExtendScript math linter checking off-screen, title-safe/9:16 social zones, occlusion, `ADD`/`SCREEN` missing backdrop, linear keys, holds, unison starts, cut-offs — isolating `TextDocument` reads + `$.gc()` for AE stability), and `ae_render` (`aerender` with explicit `-s`/`-e` bounds, GPU OOM `code: 19969` detection + software fallback, and `@pulse/media-engine` FFmpeg black/freeze/loudness QA).

---

## 4. Immediate Action Items for Milestone 2 Planning

1. Fix the M1 `ae_capture_frame` `resolutionFactor` undo-pollution bug and `alpha = 255` opaque compositing in an early M2/M3 polish commit.
2. Design `packages/media-engine` as pure TypeScript + hardened `FfmpegRunner` + optional Python Whisper/VAD sidecar.
3. Build `apps/pulse-premiere` with `premiere_checkpoint_sequence`, dot-free QE `exportFramePNG` (composited over black), `$.evalFile()` cached ES3 host helpers, QE clip matching by `start.ticks`, and the 16-tool focused MCP surface.
