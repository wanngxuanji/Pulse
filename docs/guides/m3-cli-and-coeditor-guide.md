# Operator Guide: CLI, Realtime Co-Editor, Pro Motion & Learning Modes

Operator reference for **Pulse** across `@pulse/cli`, `@pulse/premiere-mcp` (**32 tools**), `@pulse/ae-mcp` (**23 tools**), and `@pulse/skill-manager` (**5** first-party Pulse skills + deterministic learning extractors).

---

## 1. One-Command CLI Quick Start (`@pulse/cli`)

Build the monorepo first so CEP bundles and MCP server entrypoints exist on disk:

```bash
pnpm install
pnpm build
```

You can invoke the CLI directly from the workspace build (`node tools/installer/dist/cli.js <command>`) or via `pnpm --filter @pulse/cli exec node dist/cli.js <command>`.

### `pulse setup` — Deploy CEP Bundles, Merge MCP Configs & Install Skills

`pulse setup` defaults strictly to **`--scope project`** so user-global agent configs and skill directories are never modified unless you explicitly pass `--scope user`.

```bash
# Preview every action without touching disk
node tools/installer/dist/cli.js setup --dry-run

# Default project-scoped setup (Premiere Pro + After Effects, Claude + Antigravity + Codex)
node tools/installer/dist/cli.js setup --client-id claude-code

# Symlink CEP bundles during active development (Windows falls back to directory junctions on EPERM)
node tools/installer/dist/cli.js setup --apps premiere,after-effects --clients claude,antigravity,codex --symlink

# Explicit user-global MCP config + skill installation
node tools/installer/dist/cli.js setup --scope user --clients claude,antigravity,codex
```

**Supported `setup` options:**

| Flag                                   | Description                                                                        |
| :------------------------------------- | :--------------------------------------------------------------------------------- |
| `--apps <list>` / `--app <list>`       | Comma-separated Adobe hosts: `premiere`, `after-effects` (default: both)           |
| `--clients <list>` / `--client <list>` | Comma-separated MCP clients: `claude`, `antigravity`, `codex` (default: all three) |
| `--scope <project\|user>`              | Install scope (default: `project`)                                                 |
| `--client-id <id>`                     | Agent `clientId` passed to MCP servers (default: `mcp-client`)                     |
| `--project-dir <dir>`                  | Target project root for `project` scope (default: current working directory)       |
| `--repo-root <dir>`                    | Pulse monorepo root containing built CEP bundles and MCP servers                   |
| `--skills-root <dir>`                  | Custom source directory for local skills (default: `<repoRoot>/.agents/skills`)    |
| `--symlink`                            | Symlink/junction CEP bundles into Adobe CEP extensions instead of copying          |
| `--no-debug-mode`                      | Skip setting `CSXS.9`–`CSXS.15` `PlayerDebugMode = "1"` (`REG_SZ` / `-string`)     |
| `--skip-cep`                           | Skip CEP extension deployment and CSXS debug-mode configuration                    |
| `--skip-mcp`                           | Skip MCP client config merging                                                     |
| `--skip-skills`                        | Skip installing Pulse skills                                                       |
| `--overwrite-skills`                   | Overwrite existing skill folders if already present                                |
| `--dry-run`                            | Preview all operations without writing files                                       |
| `--json`                               | Emit machine-readable JSON output                                                  |

**Safe `.bak` atomic MCP config merging:**

| Client        | `--scope project` (default)          | `--scope user` (explicit opt-in)   |
| :------------ | :----------------------------------- | :--------------------------------- |
| `claude`      | `<projectDir>/.mcp.json`             | `~/.claude.json`                   |
| `antigravity` | `<projectDir>/.antigravity/mcp.json` | `~/.gemini/config/mcp_config.json` |
| `codex`       | `<projectDir>/.codex/config.toml`    | `~/.codex/config.toml`             |

- Preserves all unrelated top-level keys, comments, and MCP servers verbatim.
- Writes an atomic `<configPath>.bak` backup before updating an existing file and commits changes via same-directory temp file + rename.
- Idempotent on repeated runs, and fails loudly without modifying the file if existing JSON or TOML is invalid.

### `pulse pair` — Redeem Pairing Bundle into DPAPI Credential Store

1. Open **Window → Extensions → Pulse — Premiere Pro** or **Pulse — After Effects**.
2. In the **Security** tab (**Pair New Client**), generate a pairing bundle (`pulse-pair-v1.<payload>`) and 6-digit PIN for your `clientId`.
3. Redeem and optionally verify live connectivity:

```bash
node tools/installer/dist/cli.js pair --key "pulse-pair-v1.<redacted-bundle>" --pin "<6-digit-pin>" --verify
```

**Supported `pair` options:** `--key` / `--pairing-key` (required), `--pin` (required), `--verify` (connects over loopback and runs `health_check`), `--discovery-file <path>`, `--port <1-65535>`, `--json`.

> **Security invariant:** `pulse pair` stores the decrypted credential in Windows DPAPI (`%LOCALAPPDATA%\Pulse\secrets`), immediately zeroes the in-memory secret buffer, and never prints raw secret bytes, pairing keys, or PINs.

### `pulse doctor` — Read-Only Environment & Integration Diagnostics

```bash
node tools/installer/dist/cli.js doctor --json
```

**Supported `doctor` options:** `--scope <project|user>`, `--clients <list>`, `--project-dir <dir>`, `--repo-root <dir>`, `--json`.

`pulse doctor` is strictly non-mutating and checks:

1. Node.js runtime (`>= 20`).
2. Adobe Premiere Pro & After Effects installation paths (2024–2026+).
3. Deployed CEP bundles (`com.pulse.premiere`, `com.pulse.ae`).
4. `CSXS.9`–`CSXS.15` `PlayerDebugMode` type/value (`REG_SZ "1"` / `-string 1`) and CEP signature failure logs.
5. `ffmpeg` and `ffprobe` availability on `PATH`.
6. Optional Python `faster-whisper` package availability.
7. Live loopback endpoints in `endpoints.json`.
8. Paired client slot IDs (enumerated via `listAgentIds` only — never reads or prints secret material).
9. MCP configuration presence for the selected scope and clients.

### `pulse skills list` & `pulse skills install`

```bash
# List local skills available in the repository catalog
node tools/installer/dist/cli.js skills list --json

# Install all 5 Pulse-native skills into the current project (default scope: project)
node tools/installer/dist/cli.js skills install \
  --targets claude,antigravity,codex \
  --skills pulse-premiere-coeditor,pulse-ae-motion-craft,pulse-pr-ae-roundtrip,pulse-learn-from-project,pulse-learn-from-video

# Install into user-global skill directories (explicit opt-in)
node tools/installer/dist/cli.js skills install --scope user --targets claude,antigravity,codex --dry-run
```

**Skill destination paths:**

| Target        | `--scope project` (default)                                   | `--scope user` (explicit opt-in) |
| :------------ | :------------------------------------------------------------ | :------------------------------- |
| `claude`      | `<projectDir>/.claude/skills`                                 | `~/.claude/skills`               |
| `antigravity` | `<projectDir>/.agents/skills`                                 | `~/.gemini/config/skills`        |
| `codex`       | `<projectDir>/.agents/skills` (deduplicated with Antigravity) | `~/.codex/skills`                |

`@pulse/skill-manager` refuses to read `docs/reference-skills/`, validates skill folder names against traversal characters, prevents self-copy/self-deletion when source and destination match, and blocks symlink escapes.

---

## 2. Premiere Pro 2025 Realtime Co-Editor Workflow

`@pulse/premiere-mcp` exposes **32 MCP tools** (**24** Premiere Pro tools: 23 host RPC bridge methods + `premiere_extract_project_style`, and **8** local Media/SFX Engine tools) plus the `pulse://premiere/live-context` MCP resource. For live co-editing alongside a human editor, follow the **Observe → Discover → Batch Edit → Mix → Verify** loop:

1. **Read live editor context (`premiere_get_live_context` or `premiere_get_edit_context`):**
   - Returns `hasActiveSequence`, `sequence` summary, `playheadSec`/`playheadTicks`/`timecode`, `selectedVideoClips`, `selectedAudioClips`, and `undoStackIndex` (`premiere_get_edit_context` additionally bundles nearby timeline clips and selected clip effects in one call).
2. **Discover real installed host assets (`premiere_list_installed_assets`):**
   - Queries QE for installed `video_effect`, `audio_effect`, `video_transition`, and `audio_transition` names, and scans local Adobe directories for:
     - `.mogrt` Motion Graphics Templates (ZIP-parsed Essential Graphics `controls` when `includeMogrtControls: true`),
     - `.cube` and `.look` LUTs (`kind: "lut"`), and
     - `.prfpset` Premiere effect presets (`kind: "preset"`, surfaced with `readOnly: true` for discovery).
3. **Inspect applied clip stacks (`premiere_inspect_clip_effects`):**
   - Reads every applied component (`displayName`, `matchName`) and readable parameter values (`includePropertyValues: true`) on a target clip before tweaking Lumetri, transform, or audio effects.
4. **Place and populate MOGRTs (`premiere_place_mogrt`):**
   - Imports a `.mogrt` onto `videoTrackOffset` / `audioTrackOffset` at `timeSec`, binds `textParams` and Essential Graphics `params`, and reports `updatedParams`, `availableControls`, and `warnings`.
5. **Execute ordered edits in one round-trip (`premiere_batch_execute`):**
   - Runs up to 50 ordered `premiere.*` steps in a single ExtendScript call with optional `autoCheckpoint: true`, `checkpointLabel`, and `stopOnError: true`, returning per-step `receipts`.
   - Rejects nested `premiere.batch_execute` steps and automatically elevates the RPC permission tier to `destructive` if any step is destructive (`edit_clips` `remove`, `manage_tracks` `delete`, `checkpoint_sequence` `undo`, `apply_effect_or_transition` `remove`, or dynamic `$step` action indirection).
6. **Mix SFX and speech with linear dB gain scaling (`premiere_set_clip_motion`):**
   - Static `volumeDb` values and `volumeDb` keyframes convert decibels to Premiere's normalized linear amplitude scale (`0.17782794 * 10^(dB / 20)` clamped to `[0, 1]`, with `<= -96 dB` mapped to `0`, where `0.17782794` is Premiere's `0 dB` unity level), enabling accurate dialogue levels, smooth speech ducking, and EditAtlas/local SFX layering sourced via `media_search_sfx`.
7. **Inspect rendered frames visually (`premiere_capture_frame`):**
   - Captures an opaque PNG (alpha composited over black) at the active playhead or a specific `timeSec` and returns both a native MCP image block and frame metadata JSON.

---

## 3. After Effects 2025 Pro Motion Workflow

`@pulse/ae-mcp` exposes **23 dedicated After Effects MCP tools** (22 host RPC bridge methods + `ae_extract_project_style`) plus the `pulse://ae/live-context` MCP resource, built for studio-grade motion graphics with single-undo safety, Essential Graphics authoring (`ae_essential_graphics`), alpha overlay / `.mogrt` export (`ae_render_overlay`), and visual verification (`ae_capture_frame`, `ae_capture_clip`):

### Upgraded Core Primitives

- **`ae_add_layer`:** Creates `solid`, `text` (with `resetNeutralTextDocument` character-panel hygiene, optional `textStyle` and `boxSize`), `shape` (with structured `shapeSpec`: `rect`, `ellipse`, `star`, `polygon`, `path`, fill/stroke), `null`, `adjustment`, `camera` (`focalLength`), `light` (`lightType`: `parallel`, `spot`, `point`, `ambient`), `precomp` (`sourceCompId`), and `footage` (`footagePath`), plus `position`, `anchorPoint`, `inPoint`, `outPoint`, and `threeD`.
- **`ae_set_property`:** Sets static `value`, `keyframes`, and/or `expression` by `propertyPath`, with `interp` supporting `linear`, `bezier`, `hold`, `spring`, and `bounce` (tuned via `springConfig: { stiffness, damping, mass }`).
- **`ae_apply_effect`:** Supports `action: "add" | "set" | "enable" | "disable" | "remove"`, `.ffx` animation presets via `presetPath`, and automatic rollback if parameter application fails while adding a new effect.

### Pro Motion & Essential Graphics Tools

| Tool                    | Capabilities                                                                                                                                                                                                                                                                                                                                                                          |
| :---------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ae_modify_layer`       | `update`, `reorder`, `duplicate`, or `delete` (destructive tier); updates `enabled`, `audioEnabled`, `solo`, `shy`, `locked`, `blendMode`, `motionBlur`, `threeD`, `collapseTransformation`, `parentIndex`, `separateDimensions`, timing (`inPoint`/`outPoint`/`startTime`), and comp-level `compMotionBlur`/`compShutterAngle`/`compBgColor`.                                        |
| `ae_precompose`         | Groups `layerIndices` into a named nested composition with `moveAllAttributes`.                                                                                                                                                                                                                                                                                                       |
| `ae_style_text`         | Styles `text`, `font`, `fontSize`, `fillColor`/`applyFill`, `strokeColor`/`strokeWidth`/`applyStroke`/`strokeOverFill`, `tracking`, `leading`/`autoLeading`, `justification`, `allCaps`, `smallCaps`, `fauxBold`, `fauxItalic`, and `baselineShift`.                                                                                                                                  |
| `ae_text_animate`       | Builds kinetic text animators (`fade_up`, `slide_in`, `scale_pop`, `tracking_reveal`, `character_offset`, `blur_in`, `custom`) with `basedOn` (`characters`, `characters_excluding_spaces`, `words`, `lines`), `units` (`percentage` or `index`), `selectorMode` (`range`, `wiggly`, `expression`), `startTime`, `duration`, `staggerOverlap`, and optional `clipToBoundsMask: true`. |
| `ae_mask_and_matte`     | Adds vector masks (`rect`, `ellipse`, `polygon`, `bezier` with `mode`, `inverted`, `feather`, `opacity`, `expansion`) and configures `trackMatte` (`none`, `alpha`, `alpha_inverted`, `luma`, `luma_inverted`) against a matte layer.                                                                                                                                                 |
| `ae_essential_graphics` | Lists (`read` tier), adds, renames, or names Essential Graphics controllers (`add_properties`, `rename_controller`, `set_template_name`), including `mediaReplacement` bindings, before exporting `.mogrt` templates.                                                                                                                                                                 |
| `ae_batch_execute`      | Executes up to 50 ordered `ae.*` steps inside one atomic `UndoGroup` with `$stepId` output references, fail-closed permission tier resolution, and built-in `reviewMotion: true` critique (`off_screen_bounds`, `linear_only_keyframes`, `unison_start_times`, `expression_error`, `zero_duration_layer`).                                                                            |

### Multi-Frame Contact-Sheet Vision QA (`ae_capture_frame`)

Pass `times` (up to 9 timestamps across entrance, midpoint, settle, and exit) and `columns` (`1`–`4`) to render a single PNG contact sheet returned as a native MCP image alongside `isContactSheet` and `times` metadata:

```json
{
  "compName": "Hero_Title_1080p",
  "times": [0.1, 0.35, 0.6, 1.0, 1.8, 2.5],
  "columns": 3,
  "scale": 0.5,
  "format": "png"
}
```

---

## 4. Deterministic Learning Modes (Zero External LLM API Keys)

Pulse separates **deterministic telemetry extraction** (executed locally in TypeScript and FFmpeg with zero external API calls) from **skill/recipe authoring** (performed directly by the user's own connected AI agent using Pulse-native skills).

### Deterministic Extractor Tools

| Tool                                | Server                | What It Extracts                                                                                                                                                                                                                                                                                                     |
| :---------------------------------- | :-------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `premiere_extract_project_style`    | `@pulse/premiere-mcp` | `ProjectStyleTelemetry` from the live Premiere Pro sequence: resolution/fps/duration, shot pacing (`averageShotLengthSec`, `medianShotLengthSec`, `minShotLengthSec`, `maxShotLengthSec`, `cutsPerMinute`), marker density, track counts, and sorted `effectFrequencies` (with optional `inspectClipEffects: true`). |
| `ae_extract_project_style`          | `@pulse/ae-mcp`       | `ProjectStyleTelemetry` from the live After Effects project/comp: resolution/fps/duration, comp/layer counts, `layerTypes` distribution, `expressionCount`, `keyframedPropertyCount`, and sorted `effectFrequencies` (with optional `inspectLayerProperties: true`).                                                 |
| `media_extract_reference_breakdown` | `@pulse/premiere-mcp` | `ReferenceBreakdownTelemetry` from a local video/audio file (no Adobe app required): FFprobe provenance/canvas, FFmpeg scene cuts/ASL/cuts-per-minute, BPM beat grid, and LUFS integrated loudness / true peak / clipping / black-lead metrics.                                                                      |

### Included First-Party Pulse Skills (`.agents/skills/`)

1. **`pulse-premiere-coeditor`** — Live Premiere Pro co-editing workflow (context inspection, installed asset discovery, MOGRTs, atomic batches, linear dB SFX mixing, visual frame/clip verification).
2. **`pulse-ae-motion-craft`** — Studio After Effects motion graphics workflow (typography hygiene, vector shapes, kinetic text animators, masks/mattes, spring/bounce curves, `reviewMotion`, multi-frame contact sheets).
3. **`pulse-pr-ae-roundtrip`** — Cross-app Premiere Pro <-> After Effects workflow (match sequence spec, render verified alpha overlays or `.mogrt` templates via `ae_render_overlay`, checkpoint, place on upper tracks, verify composite).
4. **`pulse-learn-from-project`** — Compiles `premiere_extract_project_style` or `ae_extract_project_style` telemetry into a project-local `./.agents/skills/<style-slug>/SKILL.md` and executable `recipe.json`.
5. **`pulse-learn-from-video`** — Compiles `media_extract_reference_breakdown` telemetry (plus optional `media_transcribe` / `media_detect_silences`) into a project-local `VIDEO.md` beat sheet and executable Pulse batch recipe.
