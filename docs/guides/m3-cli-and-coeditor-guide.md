# Operator Guide: CLI, Realtime Co-Editor, Pro Motion & Learning Modes

Operator reference for **Pulse** (**61 MCP tools** total) across `@pulse/cli`, `@pulse/premiere-mcp` (**33 tools**), `@pulse/ae-mcp` (**28 tools**), and `@pulse/skill-manager` (**5** first-party Pulse skills + deterministic learning extractors).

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
| `--allow-downgrade`                    | Explicitly allow downgrading an installed CEP bundle to an older semver version    |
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

1. After `pulse setup`, restart Premiere Pro or After Effects once — the 3-extension CEP 12 bundle (`keepalive` + `panel` + `approval` over internal `CSEvent` IPC) starts the invisible `com.pulse.<app>.keepalive` server automatically on `applicationActivate`, even before the visible panel is opened.
2. Open **Window → Extensions → Pulse — Premiere Pro** or **Pulse — After Effects**.
3. In the **Security** tab (**Pair New Client**), generate a pairing bundle (`pulse-pair-v1.<payload>`) and 6-digit PIN for your `clientId` (or click **MCP Config** in the panel header to copy a secret-free client snippet).
4. Redeem and optionally verify live connectivity:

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
3. Deployed CEP bundles (`com.pulse.premiere`, `com.pulse.ae`) and pure-Node XMLDSig + SHA-256 manifest verification (`META-INF/signatures.xml`) on the deployed CEP directories.
4. `CSXS.9`–`CSXS.15` `PlayerDebugMode` type/value (`REG_SZ "1"` / `-string 1`) and CEP signature failure logs — passes cleanly without `PlayerDebugMode` when deployed CEP bundles pass signature verification.
5. `ffmpeg` and `ffprobe` availability on `PATH`.
6. Optional Python `faster-whisper` package availability.
7. Live loopback endpoints in `endpoints.json`.
8. Paired client slot IDs (enumerated via `listAgentIds` only — never reads or prints secret material).
9. MCP configuration presence for the selected scope and clients.

### `pulse diagnostics` — Redacted Support Diagnostics Bundle

```bash
node tools/installer/dist/cli.js diagnostics --json
```

**Supported `diagnostics` options:** `--scope <project|user>`, `--clients <list>`, `--project-dir <dir>`, `--repo-root <dir>`, `--json`.

`pulse diagnostics` runs `pulse doctor` alongside runtime metadata (`cliVersion`, `platform`, `arch`, `nodeVersion`, `timestamp`) and an explicit allowlist of non-secret environment variables (`PULSE_CLIENT_ID`, `PULSE_PREMIERE_RUNTIME`, `CI`, `NODE_ENV`), then applies fail-closed recursive redaction (`[REDACTED]`) across sensitive keys, `Authorization` headers (`Bearer`, `Basic`, `Digest`, `Token`, `ApiKey`, and raw/quoted values), `pulse-pair-v*` pairing bundles, PEM private keys, and 40+ character hex secrets.

### Release Packaging, Signing & QA Scripts (v1.5.0)

Pulse ships zero-external-dependency pure-Node ESM scripts under `scripts/` for signing, packaging, UXP distribution, consumer smoke verification, and TDD gating:

| Script                                  | Purpose                                                                                                                                                                                                                                                            |
| :-------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/sign-cep.mjs`                  | Self-signed CEP `.zxp` signing pipeline using SHA-256-pinned `ZXPSignCmd`, ephemeral zero-wiped `.p12` temp files, and secret/password redaction (`--allow-unsigned-fallback` for dry runs).                                                                       |
| `scripts/verify-cep-signature.mjs`      | Pure-Node XMLDSig + SHA-256 manifest verification gate for CEP directories or `.zxp` archives (invoked by `pnpm verify:cep-signature` and CI).                                                                                                                     |
| `scripts/build-uxp-ccx.mjs`             | Deterministic zero-UDT Premiere Pro UXP `.ccx` packer & CRC-32/decompression self-verifier (installable via Adobe UPIA without UXP Developer Tool).                                                                                                                |
| `scripts/package-release-artifacts.mjs` | Deterministic release packer producing CEP `.zip` (preserving `META-INF/signatures.xml`), optional `.zxp`, UXP `.ccx`, MCP `.mcpb` bundles, and sorted `SHA256SUMS.txt`.                                                                                           |
| `scripts/smoke-consumer.mjs`            | Isolated consumer smoke test: packs `@pulse/ae-mcp`, `@pulse/premiere-mcp`, and `@pulse/cli`, scans `.tgz` tarballs in pure Node for hygiene, and runs live `StdioClientTransport` MCP handshakes (`28` AE + `33` Premiere tools) on isolated discovery endpoints. |
| `scripts/verify-red-green.mjs`          | Zero-dependency JUnit XML RED/GREEN/PAIR TDD verifier for Vitest (`--reporter=junit`).                                                                                                                                                                             |

```bash
# Package all prebuilt release artifacts + SHA256SUMS.txt
node scripts/package-release-artifacts.mjs --out-dir dist-release --version 1.5.0 --json

# Run isolated tarball hygiene + live MCP stdio consumer smoke test
node scripts/smoke-consumer.mjs --json

# Build a deterministic UXP .ccx package
node scripts/build-uxp-ccx.mjs --source apps/pulse-premiere/uxp-plugin/dist/uxp-bundle --out dist-release/pulse-premiere-uxp-v1.5.0.ccx --json
```

**External CEP hash store & version downgrade protection:** `pulse setup` records each deployed CEP bundle's `bundleId`, `version`, `contentSha256`, `signed` flag, and install mode in an external `installed-cep-hash.json` file under the Pulse data directory (never inside the CEP bundle itself, so `META-INF/signatures.xml` stays valid). Installing an older semver version over a newer recorded version is rejected (`ERR_PERMISSION_DENIED`) unless `--allow-downgrade` is explicitly passed.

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

`@pulse/premiere-mcp` exposes **33 MCP tools** (**25** Premiere Pro tools: host RPC bridge methods, speech-aware `premiere_duck_music`, and `premiere_extract_project_style`, plus **8** local Media/SFX Engine tools) plus the `pulse://premiere/live-context` MCP resource. For live co-editing alongside a human editor, follow the **Observe → Discover → Batch Edit → Mix → Verify** loop:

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
6. **Mix SFX and speech with linear dB gain scaling (`premiere_set_clip_motion` & `premiere_duck_music`):**
   - Static `volumeDb` values and `volumeDb` keyframes convert decibels to Premiere's normalized linear amplitude scale (`10^((dB - 15) / 20)` clamped to `[0, 1]`, with `<= -96 dB` mapped to `0`, where `0 dB` maps to `~0.17782794` unity level), enabling accurate dialogue levels, smooth speech ducking, and EditAtlas/local SFX layering sourced via `media_search_sfx`.
   - Use `premiere_duck_music` to automate speech-aware music ducking on a target audio clip (`musicTarget`) from either explicit `speechRegions` or `dialogueMediaPath` silence analysis (`dryRun: true` previews merged speech regions and clip-edge-clamped `Volume > Level` keyframes before mutating the sequence).
7. **Inspect rendered frames visually (`premiere_capture_frame`):**
   - Captures an opaque PNG (alpha composited over black) at the active playhead or a specific `timeSec` and returns both a native MCP image block and frame metadata JSON.

---

## 3. After Effects 2025 Pro Motion Workflow

`@pulse/ae-mcp` exposes **28 dedicated After Effects MCP tools** (27 host RPC bridge methods + `ae_extract_project_style`) plus the `pulse://ae/live-context` MCP resource, built for studio-grade motion graphics with single-undo safety, Essential Graphics authoring (`ae_essential_graphics`), alpha overlay / `.mogrt` export (`ae_render_overlay`), and visual verification (`ae_capture_frame`, `ae_capture_clip`):

### Upgraded Core Primitives

- **`ae_add_layer`:** Creates `solid`, `text` (with `resetNeutralTextDocument` character-panel hygiene, optional `textStyle` and `boxSize`), `shape` (with structured `shapeSpec`: `rect`, `ellipse`, `star`, `polygon`, `path`, fill/stroke), `null`, `adjustment`, `camera` (`focalLength`), `light` (`lightType`: `parallel`, `spot`, `point`, `ambient`), `precomp` (`sourceCompId`), and `footage` (`footagePath`), plus `position`, `anchorPoint`, `inPoint`, `outPoint`, and `threeD`.
- **`ae_set_property`:** Sets static `value`, `keyframes` (with optional `replaceKeyframes: true` to atomically replace existing keyframes on the property), and/or `expression` by `propertyPath`, with `interp` supporting `linear`, `bezier`, `hold`, `spring`, and `bounce` (tuned via `springConfig: { stiffness, damping, mass }`).
- **`ae_capture_clip`:** Renders short MP4 preview clips via `aerender` (with GPU-OOM software fallback, in-host Render Queue MP4 preview for unsaved/dirty projects (`render_preview_clip`), and pure-JS PNG filmstrip fallback) paired with single-pass `signalstats` + `tblend` visual QA (`hasBlackFrames`, `blackFrameCount`, `isFrozen`, `frozenFrameRatio`, `meanFrameDiff`, `meanLuma`, `maxSaturation`, `isDarkCompWithChroma`, `hasColorCast`, `qaWarnings`).
- **`ae_apply_effect`:** Supports `action: "add" | "set" | "enable" | "disable" | "remove"`, `.ffx` animation presets via `presetPath`, and automatic rollback if parameter application fails while adding a new effect.

### Pro Motion & Essential Graphics Tools

| Tool                      | Capabilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| :------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ae_get_layer_properties` | Deep `.aep` property-tree introspection up to `maxDepth` (1–12), with optional `includeKeyframes` (capped by `maxKeyframesPerProperty`), `includeShapePaths` (Bezier paths and `TextDocument` typography), and `nonDefaultOnly` filtering.                                                                                                                                                                                                                                                                         |
| `ae_modify_layer`         | `update`, `reorder`, `duplicate`, or `delete` (destructive tier); updates `enabled`, `audioEnabled`, `solo`, `shy`, `locked`, `blendMode`, `motionBlur`, `threeD`, `collapseTransformation`, `parentIndex`, `separateDimensions`, timing (`inPoint`/`outPoint`/`startTime`), and comp-level `compMotionBlur`/`compShutterAngle`/`compBgColor`.                                                                                                                                                                     |
| `ae_precompose`           | Groups `layerIndices` into a named nested composition with `moveAllAttributes`.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ae_style_text`           | Styles `text`, `font`, `fontSize`, `fillColor`/`applyFill`, `strokeColor`/`strokeWidth`/`applyStroke`/`strokeOverFill`, `tracking`, `leading`/`autoLeading`, `justification`, `allCaps`, `smallCaps`, `fauxBold`, `fauxItalic`, `baselineShift`, and per-substring rich text `characterRanges` (AE 24.3+).                                                                                                                                                                                                         |
| `ae_text_animate`         | Builds kinetic text animators (`fade_up`, `slide_in`, `scale_pop`, `tracking_reveal`, `character_offset`, `blur_in`, `custom`) with `basedOn` (`characters`, `characters_excluding_spaces`, `words`, `lines`), `units` (`percentage` or `index`), `selectorMode` (`range`, `wiggly`, `expression`), `startTime`, `duration`, `staggerOverlap`, and optional `clipToBoundsMask: true`.                                                                                                                              |
| `ae_mask_and_matte`       | Adds vector masks (`rect`, `ellipse`, `polygon`, `bezier` with `mode`, `inverted`, `feather`, `opacity`, `expansion`) and configures `trackMatte` (`none`, `alpha`, `alpha_inverted`, `luma`, `luma_inverted`) against a matte layer.                                                                                                                                                                                                                                                                              |
| `ae_layout`               | 2D affine geometry helpers: `get_bounds` (read tier), `set_anchor` (preserves visual position), `align_layers` (`comp`/`selection`/`safe_title`/`safe_action`), `distribute_layers` (`gaps`/`centers`), and `resize_comp`.                                                                                                                                                                                                                                                                                         |
| `ae_shape_ops`            | Multi-group vector authoring (`add_group` with optional `originCompTopLeft`), all 10 shape operators (`add_operator`), stroke dash/cap/join (`set_stroke_style`), `create_from_text`, `create_from_vector`, and `apply_layer_style` (gradient fills/strokes use `ae_apply_effect`).                                                                                                                                                                                                                                |
| `ae_scene_3d`             | 3D scene authoring & inspection: `inspect_scene` (read tier), `set_comp_renderer` (`classic_3d`/`cinema_4d`/`advanced_3d`), `setup_camera`, `camera_move` (`dolly`/`truck`/`pedestal`/2-null `orbit`/`rack_focus`/`waypoints` + optional `handheld` rig), and `setup_light`.                                                                                                                                                                                                                                       |
| `ae_list_fonts`           | Lists installed After Effects PostScript font names via `app.fonts.allFonts` (AE 24.0+, read tier) with `search`, `family`, `includeSubstitutes`, and `offset`/`limit` pagination.                                                                                                                                                                                                                                                                                                                                 |
| `ae_sample_comp`          | Read-only multi-timestamp sampler returning layer property values, active state, and optional 2D affine `compBounds` across `times` in one round-trip.                                                                                                                                                                                                                                                                                                                                                             |
| `ae_essential_graphics`   | Lists (`read` tier), adds, renames, or names Essential Graphics controllers (`add_properties`, `rename_controller`, `set_template_name`), including `mediaReplacement` bindings, before exporting `.mogrt` templates.                                                                                                                                                                                                                                                                                              |
| `ae_batch_execute`        | Executes up to 50 ordered `ae.*` steps inside one atomic `UndoGroup` with `$stepId` output references, fail-closed permission tier resolution, and expanded 14-check `reviewMotion: true` critique (`off_screen_bounds`, `linear_only_keyframes`, `unison_start_times`, `expression_error`, `zero_duration_layer`, `bbox_clipping`, `bbox_overlap`, `small_text`, `insufficient_read_time`, `motion_blur_mismatch`, `layer_flag_left_on`, `upscaled_vector_no_collapse`, `dead_air_hold`, `empty_boundary_frame`). |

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
