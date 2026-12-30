---
name: pulse-learn-from-video
description: Extract deterministic pacing, scene-cut, beat-grid, and loudness telemetry from a local reference video via Pulse MCP (zero external LLM API keys) and compile it into a reusable VIDEO.md breakdown and executable Pulse batch recipe.
license: SEE LICENSE IN LICENSE
tags: [pulse, learning, reference-video, breakdown, pacing, beats, loudness, recipe]
---

# Pulse Learn From Video

Reverse-engineer the edit rhythm, audio mix, and structural cadence of a local reference video using Pulse's deterministic FFmpeg/FFprobe telemetry — zero external LLM API keys required — and translate it into a repeatable `VIDEO.md` spec plus an executable Pulse batch recipe.

## 1. Extract Deterministic Reference Telemetry

1. Call `media_extract_reference_breakdown` with `mediaPath` pointing to the local reference video.
   - Optional tuning: `sceneThreshold` (default `0.35`; lower to `0.2` for subtle cuts, raise to `0.45` for flashy motion), `minSceneDurationSec`, `bpmHint`, `beatsPerBar`, `blackLeadLookaheadSec`.
   - Runs locally via `@pulse/media-engine` without requiring Premiere Pro or After Effects to be open.
2. When speech pacing or caption density matters, also call:
   - `media_transcribe` — word-level transcript and words-per-minute speaking cadence.
   - `media_detect_silences` — breath/pause structure and jump-cut tightness.

## 2. Interpret the Returned `ReferenceBreakdownTelemetry`

Anchor every creative decision in the measured numbers:

- **Provenance & Canvas:** `width`, `height`, `provenance.fps`, `provenance.durationSec`, `formatName`, `hasVideo`, `hasAudio`.
- **Visual Pacing (`scenes`):**
  - `cutCount`, `shotCount`, `averageShotLengthSec`, `cutsPerMinute`, and `cutTimestampsSec`.
  - Classify rhythm: rapid montage (`> 25 cuts/min`, `< 2.4s` ASL), dynamic creator edit (`12–25 cuts/min`), or deliberate narrative (`< 12 cuts/min`).
- **Musical Grid (`rhythm`):**
  - `bpm`, `beatsPerBar`, `beatCount`, `offsetSec`.
  - Compare `scenes.cutTimestampsSec` against the beat interval (`60 / bpm`) to determine whether cuts lock to beats/bars or follow speech cadence.
- **Audio Mix & Delivery (`loudness`):**
  - `integratedLufs` (e.g. `-14 LUFS` web/social target vs `-16 LUFS` podcast/YouTube voice), `truePeakDbtp`, `loudnessRangeLu`, `isClipping`, and `blackLeadSec`.

## 3. Map Reference Mechanics to Local Host Assets

Before generating an executable recipe:

- For Premiere Pro remakes: call `premiere_list_installed_assets` to select real installed transitions, effects, LUTs, and `.mogrt` titles, and `media_search_sfx` to source beat/cut accent SFX.
- For After Effects remakes: call `ae_list_effects` to map motion treatments to exact installed `matchName`s.

## 4. Produce `VIDEO.md` + Pulse Batch Recipe

Write two clean project-local outputs:

1. **`VIDEO.md` Breakdown:**
   - Measured telemetry summary table (resolution, fps, duration, ASL, cuts/min, BPM, LUFS, true peak).
   - Shot-by-shot / section timeline beat sheet using `scenes.cutTimestampsSec` and beat bar boundaries.
   - Typography, transition, and SFX placement rules tailored to the user's own footage (never copying copyrighted material).
2. **Pulse Batch Recipe (`.json`):**
   - Ready-to-run `premiere_batch_execute` steps (markers on beat/cut timestamps, clip placement, `volumeDb` mix targets, MOGRT titles) or `ae_batch_execute` steps (comp setup, staggered kinetic text, spring curves, `reviewMotion: true`).

## 5. Verify After Remake

- Capture frames via `premiere_capture_frame` or multi-timestamp contact sheets via `ae_capture_frame`.
- Check rendered output loudness with `media_analyze_loudness` against the reference `integratedLufs` and ensure `isClipping: false`.
