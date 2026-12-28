# Milestone 3 — Realtime Co-Editor, AE Pro Motion Primitives, Skill Manager & CLI Installer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade Pulse into a daily-driver realtime co-editor for Adobe Premiere Pro 2025 (installed Effects/Transitions/MOGRT/LUT scanner, live selection/playhead context, MOGRT placement, batch pipeline, accurate dB→linear audio mixing) and Adobe After Effects 2025 (Pro Motion Primitives, atomic batching, contact-sheet capture), packaged with `@pulse/skill-manager`, 4 Pulse-native skills, deterministic learning extractors, and the one-command `@pulse/cli` (`pulse setup`, `pulse pair`, `pulse doctor`, `pulse skills`).

**Architecture:** Extend `@pulse/protocol` with strict Zod schemas for M3 Premiere/AE/Skills contracts; add pure-Node (zero native addons, `node:zlib`-only) `.mogrt`/LUT/`.prfpset` discovery and ES3 host upgrades inside `apps/pulse-premiere` and `apps/pulse-ae`; introduce two new workspace packages (`packages/skill-manager` and `tools/installer`) that strictly isolate project-local skills and perform atomic, non-destructive MCP client registration without polluting global agent directories unless explicitly opted in.

**Tech Stack:** TypeScript 5.9 (strict ESM), Node.js `>=20` (`node:zlib`, `node:fs/promises`, `node:crypto`), Zod, Vitest 3, esbuild (TS→ES3 ExtendScript host compilation), Vite 7 (Chrome 99 IIFE CEP 12 panel bundle), `@modelcontextprotocol/sdk`, `@pulse/protocol`, `@pulse/security`, `@pulse/media-engine`, `@pulse/panel-ui`.

**Spec:** [2026-12-27-pulse-architecture-design.md](file:///d:/Code%20Project/Pulse/docs/superpowers/specs/2026-12-27-pulse-architecture-design.md) and [reference-architecture-notes.md](file:///d:/Code%20Project/Pulse/docs/reference-architecture-notes.md)

## Global Constraints

- **Zero native addons (`node-gyp`):** Every new feature (including `.mogrt` ZIP parsing and AE multi-frame PNG contact-sheet tiling) MUST run on pure Node built-ins (`node:zlib`, `node:crypto`, `node:fs`) on Node 20–24 across `windows-latest` and `ubuntu-latest`.
- **Strict ES3 ExtendScript bundles:** All host code in `apps/pulse-premiere/cep-plugin/host/` and `apps/pulse-ae/cep-plugin/host/` must pass their `build-host.mjs` ES3/ES5-method guards and never use ES6 syntax or ES5 runtime array/string methods (`indexOf`, `map`, `forEach`, `trim`, `Object.keys`, `JSON`).
- **Zero global agent config pollution by default:** `@pulse/skill-manager` and `@pulse/cli` MUST default to `project` scope and MUST NEVER write to `~/.claude`, `~/.gemini`, `~/.codex`, or `~/.agents` unless the user explicitly passes `--scope user`.
- **Zero vendored-skill mutation & clean license hygiene:** Never modify vendored upstream skills in `.agents/skills/` or `docs/reference-skills/`; `@pulse/skill-manager` MUST exclude `docs/reference-skills/` from installable catalogs; all newly authored Pulse-native skills (`pulse-*`) carry MIT license headers.
- **No secret leakage & strict `stdio` stdout hygiene:** Never log or print raw pairing secrets, DPAPI bytes, or API keys; MCP server CLIs must never write non-JSON-RPC logs to `stdout`.
- **Honest security tiers & undo safety:** `premiere.batch_execute` and `ae.batch_execute` must enforce `resolveMethodTier(method, params)` across every sub-step before executing (any destructive sub-step elevates the batch to `"destructive"`); every AE mutation wraps in `app.beginUndoGroup`/`endUndoGroup` inside `try/finally`.
- **Quality gate:** `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, and `pnpm test` must pass 100% across all workspace packages on Windows and Linux.

## Review Focus

1. **Malformed or adversarial `.mogrt` ZIP files (zip bomb / oversized entry / corrupt central directory):** `scanMogrtFiles()` must parse `definition.json` strictly in-memory without writing extracted files to disk, enforce bounded `inflateSync({ maxOutputLength })` (`<= 4 MiB`), cap scanned entry count, and skip corrupt archives with a structured warning instead of crashing the scanner.
2. **Accidental global agent directory writes (`~/.claude`, `~/.gemini`, `~/.codex`, `~/.agents`):** Both `installSkills()` and `pulse setup` must reject or skip user-global paths when `scope` is `"project"` (default) and verify path containment inside the target project root (rejecting `..` traversal and symlink escapes).
3. **MCP config merge clobbering existing servers or corrupting JSON/TOML:** Merging `pulse-premiere` and `pulse-ae` into an existing `.mcp.json` or Codex `config.toml` must preserve all unrelated entries verbatim, create a `.bak` backup on overwrite, write atomically via temp-file + rename, and fail cleanly with a typed error if the existing file is unparseable rather than truncating it.
4. **Premiere `volumeDb` negative dB clamping to silence & mid-batch permission bypass:** `volumeDb: -6` must convert accurately to Premiere's normalized linear `Volume -> Level` scale (`0.17782794 * 10^(-6/20) ≈ 0.0891`, clamped `[0, 1]`), and `premiere.batch_execute` must elevate to `"destructive"` if ANY nested step is destructive (e.g., `checkpoint_sequence(undo)` or `edit_clips(remove)`), stopping on error with per-step receipts.
5. **AE `ae_apply_effect` param rollback & `ae_batch` undo-group integrity:** When applying an effect with inline `params` fails on an invalid parameter name/value, the newly added effect must be removed so no broken effect remains on the layer; when `ae_batch` throws on step `k`, `app.endUndoGroup()` must always execute in `finally` and unknown `$step.id` references must fail before mutating the comp.

---

### Task 1: `@pulse/protocol` M3 Contracts (Premiere Discovery/MOGRT/Co-Editor, AE Pro Primitives, Skills & Learning)

**Files:**

- Modify: `packages/protocol/src/premiere.ts`
- Modify: `packages/protocol/src/ae.ts`
- Create: `packages/protocol/src/skills.ts`
- Modify: `packages/protocol/src/index.ts`
- Test: `packages/protocol/tests/m3-contracts.test.ts`

**Interfaces:**

- Consumes: existing `TICKS_RE`, `PremiereClipTargetSchema`, `PremiereTrackClipSummarySchema`, `AeCompSummarySchema`, `AeLayerSummarySchema`, `AeKeyframeEaseSchema`, `MediaProvenanceSchema` in `packages/protocol/src/`.
- Produces:
  - In `packages/protocol/src/premiere.ts`:
    - `PREMIERE_METHODS`: adds `LIST_INSTALLED_ASSETS: "premiere.list_installed_assets"`, `INSPECT_CLIP_EFFECTS: "premiere.inspect_clip_effects"`, `GET_LIVE_CONTEXT: "premiere.get_live_context"`, `PLACE_MOGRT: "premiere.place_mogrt"`, `BATCH_EXECUTE: "premiere.batch_execute"`.
    - Schemas & types: `PremiereAssetKindSchema` (`"video_effect" | "audio_effect" | "video_transition" | "audio_transition" | "mogrt" | "lut" | "preset"`), `PremiereMogrtControlSchema`, `PremiereInstalledAssetSchema`, `PremiereListInstalledAssetsParamsSchema`, `PremiereListInstalledAssetsResultSchema`, `PremiereClipEffectParamSchema`, `PremiereClipComponentSchema`, `PremiereInspectClipEffectsParamsSchema`, `PremiereInspectClipEffectsResultSchema`, `PremiereSelectedClipRefSchema`, `PremiereGetLiveContextParamsSchema`, `PremiereGetLiveContextResultSchema`, `PremierePlaceMogrtParamsSchema`, `PremierePlaceMogrtResultSchema`, `PremiereBatchStepSchema`, `PremiereBatchExecuteParamsSchema`, `PremiereBatchStepReceiptSchema`, `PremiereBatchExecuteResultSchema`.
  - In `packages/protocol/src/ae.ts`:
    - `AE_METHODS`: adds `MODIFY_LAYER: "ae.modify_layer"`, `PRECOMPOSE: "ae.precompose"`, `STYLE_TEXT: "ae.style_text"`, `TEXT_ANIMATE: "ae.text_animate"`, `MASK_AND_MATTE: "ae.mask_and_matte"`, `BATCH_EXECUTE: "ae.batch_execute"`.
    - Backward-compatible upgrades to: `AeAddLayerParamsSchema` (adds `kind` values `"camera" | "light" | "precomp" | "footage"`, optional `boxSize`, `textStyle`, `shapeSpec`, `position`, `anchorPoint`, `inPoint`, `outPoint`, `threeD`, `sourceCompId`, `footagePath`), `AeSetPropertyParamsSchema` (allows `Array<string | number>` in `propertyPath`, optional `interp: "linear" | "bezier" | "hold" | "spring" | "bounce"`, `springConfig`, and optional `expressionError` on result), `AeApplyEffectParamsSchema` (adds `action: "add" | "set" | "enable" | "disable" | "remove"`, `params`, `presetPath`, `effectIndex`), `AeCaptureFrameParamsSchema` (adds optional `times: z.array(z.number().finite()).min(1).max(9)` and `columns` for contact-sheet mode).
    - New schemas & types: `AeModifyLayerParamsSchema` / `ResultSchema`, `AePrecomposeParamsSchema` / `ResultSchema`, `AeStyleTextParamsSchema` / `ResultSchema`, `AeTextAnimateParamsSchema` / `ResultSchema`, `AeMaskAndMatteParamsSchema` / `ResultSchema`, `AeBatchStepSchema`, `AeBatchExecuteParamsSchema` / `ResultSchema`, `AeMotionReviewFindingSchema`.
  - In `packages/protocol/src/skills.ts`:
    - `SkillTargetAgentSchema` (`"claude" | "antigravity" | "codex"`), `SkillInstallScopeSchema` (`"project" | "user"`), `SkillCatalogEntrySchema`, `SkillInstallResultSchema`, `ProjectStyleTelemetrySchema`, `ReferenceBreakdownTelemetrySchema`.

- [ ] **Step 1: Write failing protocol contract tests**

Create `packages/protocol/tests/m3-contracts.test.ts` covering:

- All 5 new `PREMIERE_METHODS` schemas: `PremiereListInstalledAssetsParamsSchema` / `ResultSchema` (including MOGRT editable controls and `.prfpset` read-only flag), `PremiereInspectClipEffectsParamsSchema`, `PremiereGetLiveContextResultSchema`, `PremierePlaceMogrtParamsSchema` (rejects non-`.mogrt` path), `PremiereBatchExecuteParamsSchema` (rejects empty `steps` or `> 50` steps, accepts nested tool calls).
- Upgraded & new `AE_METHODS` schemas: `AeAddLayerParamsSchema` accepting `"camera"` + `boxSize` + backward-compatible M1 `"text"` payload; `AeSetPropertyParamsSchema` accepting numeric indices `[1, "ADBE Transform Group", "ADBE Position"]` and `interp: "spring"`; `AeApplyEffectParamsSchema` accepting `presetPath` (`.ffx`) and `action: "remove"`; `AeCaptureFrameParamsSchema` rejecting `times` length `> 9`; all 6 new AE Pro Motion schemas.
- `packages/protocol/src/skills.ts` schemas: `SkillCatalogEntrySchema`, `ProjectStyleTelemetrySchema`, `ReferenceBreakdownTelemetrySchema`.

- [ ] **Step 2: Run protocol tests to verify they fail**

Run: `pnpm --filter @pulse/protocol test`
Expected: FAIL with missing export errors for the new M3 schemas.

- [ ] **Step 3: Implement M3 protocol schemas in `packages/protocol/src/premiere.ts`, `ae.ts`, `skills.ts`, and re-export in `index.ts`**

Keep every existing M0/M1/M2 schema 100% backward-compatible (all new fields on existing schemas optional or defaulted). Enforce `.strict()` on all new Premiere/skills request & response objects.

- [ ] **Step 4: Run protocol tests, typecheck, and build**

Run: `pnpm --filter @pulse/protocol build; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/protocol typecheck }; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/protocol test }`
Expected: PASS (all existing + new M3 contract tests pass).

- [ ] **Step 5: Commit**

```bash
git add packages/protocol
git commit -m "feat(protocol): add M3 Premiere discovery/co-editor, AE pro motion, and skills contracts"
```

---

### Task 2: Premiere Pro 2025 Asset Scanner (QE Effects/Transitions + Local `.mogrt` ZIP + LUTs + `.prfpset`) & Panel UI Plugins Tab

**Files:**

- Create: `apps/pulse-premiere/cep-plugin/src/asset-scanner.ts`
- Modify: `apps/pulse-premiere/cep-plugin/host/src/effects.ts`
- Modify: `apps/pulse-premiere/cep-plugin/host/src/entry.ts`
- Modify: `apps/pulse-premiere/cep-plugin/host/src/premiere-globals.d.ts`
- Modify: `apps/pulse-premiere/cep-plugin/src/premiere-host-adapter.ts`
- Modify: `apps/pulse-premiere/cep-plugin/src/panel-runtime.ts`
- Modify: `apps/pulse-premiere/cep-plugin/src/index.ts`
- Test: `apps/pulse-premiere/cep-plugin/tests/asset-scanner.test.ts`
- Test: `apps/pulse-premiere/cep-plugin/tests/premiere-panel-runtime.test.ts`

**Interfaces:**

- Consumes: `PremiereListInstalledAssetsParamsSchema`, `PremiereListInstalledAssetsResultSchema`, `PremiereInstalledAsset`, `AeEffectInfo` from `@pulse/protocol`.
- Produces:
  - `scanLocalPremiereAssets(options?: LocalAssetScanOptions): Promise<LocalAssetScanResult>` in `apps/pulse-premiere/cep-plugin/src/asset-scanner.ts` (scans `.mogrt` directories via pure-JS in-memory ZIP central-directory reader + bounded `zlib.inflateSync`, `.cube`/`.look` LUT directories, and `.prfpset` XML preset names).
  - `readMogrtManifest(filePath: string): Promise<{ name: string; controls: PremiereMogrtControl[]; warnings: string[] }>` in `asset-scanner.ts`.
  - ES3 host handler `handleListInstalledEffects()` in `host/src/effects.ts` calling `qe.project.getVideoEffectList()`, `getAudioEffectList()`, `getVideoTransitionList()`, `getAudioTransitionList()`.
  - `PremiereCepHostAdapter` handles `PREMIERE_METHODS.LIST_INSTALLED_ASSETS` (merging QE DOM lists + Node filesystem `.mogrt`/LUT/`.prfpset` scan), exposes `canEnumerateInstalledEffects: true`, and `PremierePanelRuntime.rescanEffects()` maps discovered assets into `AeEffectInfo[]` (`category`: `"Video Effects"`, `"Audio Effects"`, `"Video Transitions"`, `"Audio Transitions"`, `"Graphics Templates (.mogrt)"`, `"Lumetri LUTs"`, `"Presets (.prfpset · read-only)"`) so the existing `@pulse/panel-ui` Plugins tab displays and filters all of them cleanly.

- [ ] **Step 1: Write failing tests for pure-JS `.mogrt` ZIP scanner, LUT/preset scanner, and Panel `rescanEffects()`**

Create `apps/pulse-premiere/cep-plugin/tests/asset-scanner.test.ts` testing:

1. Valid synthetic `.mogrt` ZIP archive (store & deflate compressed `definition.json` with Vietnamese UTF-8 text control labels + slider/color controls) extracts template name and editable controls purely in-memory without writing extracted files.
2. **Review Focus #1 (zip bomb / corrupt `.mogrt`):** oversized compressed entry exceeding 4 MiB inflate limit and truncated/corrupt ZIP file do NOT throw or crash the scan — they are skipped with a clear warning while valid `.mogrt` files in the same folder still return.
3. LUT scanner discovers `.cube` and `.look` files recursively and ignores unrelated files.
4. `.prfpset` XML scanner extracts `<Name>` elements from Premiere's preset XML and flags `readOnly: true`.
5. Update `tests/premiere-panel-runtime.test.ts` to verify `capabilities.canEnumerateInstalledEffects === true` and `runtime.rescanEffects()` populates `snapshot.effects` with merged QE + MOGRT + LUT entries.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @pulse/premiere-cep-plugin test`
Expected: FAIL (`asset-scanner` missing; `canEnumerateInstalledEffects` still `false`).

- [ ] **Step 3: Implement `asset-scanner.ts`, ES3 QE list handler, adapter merge, and `PremierePanelRuntime.rescanEffects()`**

- In `asset-scanner.ts`: implement minimal EOCD + Central Directory ZIP parser (`0x06054b50` / `0x02014b50` / `0x04034b50`), cap max entries at `256`, only read `definition.json` (or `*.json` manifest inside MOGRT), use `zlib.inflateRawSync(buf, { maxOutputLength: 4 * 1024 * 1024 })` for method `8` (deflate) and direct slice for method `0` (store). Default Windows search dirs: `%APPDATA%\Adobe\Common\Motion Graphics Templates`, `C:\Program Files\Adobe\Adobe Premiere Pro 2025\Essential Graphics`, `C:\Program Files\Adobe\Adobe Premiere Pro 2025\Lumetri\LUTs`, `%APPDATA%\Adobe\Common\LUTs`, and `%USERPROFILE%\Documents\Adobe\Premiere Pro\25.0\Profile-*\Effect Presets and Custom Items.prfpset` (all overridable via options for hermetic tests).
- In `host/src/effects.ts` & `entry.ts`: add ES3-safe `handleListInstalledEffects` wrapping each QE list call in `try/catch` so empty/unsupported lists degrade cleanly to `[]`.
- In `premiere-host-adapter.ts`: set `canEnumerateInstalledEffects: true`, wire `PREMIERE_METHODS.LIST_INSTALLED_ASSETS` (tier `"read"`), filter by optional `kinds` and case-insensitive `search`.
- In `panel-runtime.ts`: update `rescanEffects()` to call `PREMIERE_METHODS.LIST_INSTALLED_ASSETS` and project assets onto `AeEffectInfo[]`.

- [ ] **Step 4: Run build, typecheck, and tests for `@pulse/premiere-cep-plugin`**

Run: `pnpm --filter @pulse/premiere-cep-plugin build; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/premiere-cep-plugin test }`
Expected: PASS (ES3 guard clean, Vite bundle clean, all Premiere CEP + scanner tests pass).

- [ ] **Step 5: Commit**

```bash
git add apps/pulse-premiere/cep-plugin
git commit -m "feat(premiere): add QE effects/transitions, local .mogrt ZIP, LUT, and .prfpset scanner"
```

---

### Task 3: Premiere Pro 2025 Co-Editor Tools (`get_live_context`, `inspect_clip_effects`, `place_mogrt`, `batch_execute`, `volumeDb`→Linear) & `@pulse/premiere-mcp`

**Files:**

- Modify: `apps/pulse-premiere/cep-plugin/host/src/introspect.ts`
- Modify: `apps/pulse-premiere/cep-plugin/host/src/effects.ts`
- Modify: `apps/pulse-premiere/cep-plugin/host/src/timeline.ts`
- Create: `apps/pulse-premiere/cep-plugin/host/src/batch.ts`
- Modify: `apps/pulse-premiere/cep-plugin/host/src/entry.ts`
- Modify: `apps/pulse-premiere/cep-plugin/host/src/premiere-globals.d.ts`
- Modify: `apps/pulse-premiere/cep-plugin/src/premiere-host-adapter.ts`
- Modify: `apps/pulse-premiere/mcp-server/src/server.ts`
- Test: `apps/pulse-premiere/cep-plugin/tests/premiere-host-es3.test.ts`
- Test: `apps/pulse-premiere/mcp-server/tests/premiere-mcp.test.ts`

**Interfaces:**

- Consumes: Task 1 `PREMIERE_METHODS` + schemas; Task 2 `PremiereCepHostAdapter` asset listing.
- Produces:
  - ES3 host handlers:
    - `handleGetLiveContext(params)`: returns active sequence summary, current playhead (`playheadSec`, `playheadTicks`, `timecode`), `selectedVideoClips[]` and `selectedAudioClips[]` (via `clip.isSelected()`), and `undoStackIndex`.
    - `handleInspectClipEffects(params)`: returns every component on a target clip (`displayName`, `matchName`, `properties[{ displayName, value, isTimeVarying }]`).
    - `handlePlaceMogrt(params)`: validates `.mogrt` file exists via `new File(path).exists`, calls `seq.importMGT(mogrtPath, ticks, videoTrackOffset, audioTrackOffset)`, updates requested `textParams` / `params` via `clip.getMGTComponent()` (`properties[i].setValue(...)` with text-JSON preservation when `getValue()` returns Essential Graphics JSON string), and returns the placed clip + discovered editable control names.
    - `handleBatchExecute(params)`: executes ordered sub-steps (`razor_timeline`, `place_clips`, `edit_clips`, `set_clip_motion`, `apply_effect_or_transition`, `place_mogrt`, `manage_markers`, `manage_tracks`) in one ExtendScript round-trip, optionally creating a sequence checkpoint first when `autoCheckpoint: true`, stopping on first error (or continuing when `stopOnError: false`) with per-step receipts.
  - Fix in `host/src/timeline.ts`: `dbToPremiereLinearVolume(db: number): number` computing `0.17782794 * Math.pow(10, db / 20)` clamped to `[0, 1]` (with `<= -96 dB` mapped to `0`) applied inside `normalizeMotionValue("volumeDb", ...)`.
  - Tier resolution in `resolvePremiereMethodTier(method, params)`: for `PREMIERE_METHODS.BATCH_EXECUTE`, inspects every step in `params.steps` and returns `"destructive"` if ANY step resolves to `"destructive"`, else `"mutate"`.
  - `@pulse/premiere-mcp`: registers 5 new MCP tools (`premiere_list_installed_assets`, `premiere_get_live_context`, `premiere_inspect_clip_effects`, `premiere_place_mogrt`, `premiere_batch_execute`) — total 21 Premiere tools + 7 Media/SFX tools = 28 tools.

- [ ] **Step 1: Write failing tests for `volumeDb`→linear conversion, `get_live_context`, `inspect_clip_effects`, `place_mogrt`, `batch_execute`, and MCP registration**

Add tests in `apps/pulse-premiere/cep-plugin/tests/premiere-host-es3.test.ts` and `apps/pulse-premiere/mcp-server/tests/premiere-mcp.test.ts`:

1. **Review Focus #4a (`volumeDb` conversion):** `set_clip_motion` with `volumeDb: 0` writes `~0.1778`, `volumeDb: -6` writes `~0.0891` (never negative!), `volumeDb: -96` writes `0`, and `volumeDb: +15` clamps cleanly to `<= 1.0`.
2. **Review Focus #4b (batch destructive elevation & mid-batch failure):** `resolvePremiereMethodTier("premiere.batch_execute", { steps: [{ method: "premiere.edit_clips", params: { action: "remove", ... } }] })` returns `"destructive"`; benign batch returns `"mutate"`; mid-batch error returns structured `failedStepIndex` and stops remaining steps by default.
3. `get_live_context` filters only selected clips across video/audio tracks and returns current playhead timecode.
4. `inspect_clip_effects` enumerates component display names and property values (`Sharpen` → `Amount`).
5. `place_mogrt` calls `importMGT` with tick string and mutates `getMGTComponent()` text properties (including JSON-encoded text strings).
6. `@pulse/premiere-mcp` exposes all 5 new tools and routes them cleanly through the encrypted WS bridge.

- [ ] **Step 2: Run Premiere CEP & MCP tests to verify failure**

Run: `pnpm --filter @pulse/premiere-cep-plugin test; pnpm --filter @pulse/premiere-mcp test`
Expected: FAIL on missing new methods and `volumeDb` still passing raw `-6`.

- [ ] **Step 3: Implement ES3 handlers, `dbToPremiereLinearVolume`, adapter wiring, and MCP server tools**

Keep every host file strictly ES3 (no `Object.keys`, `Array.prototype.indexOf`, `trim`, `let`/`const`). Disallow nested `batch_execute` inside `batch_execute` (reject with `ERR_INVALID_PARAMS`).

- [ ] **Step 4: Run build, typecheck, and tests across Premiere CEP & MCP**

Run: `pnpm --filter @pulse/premiere-cep-plugin build; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/premiere-mcp build }; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/premiere-cep-plugin test }; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/premiere-mcp test }`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/pulse-premiere
git commit -m "feat(premiere): add live co-editor context, effect inspector, MOGRT placement, batch execute, and linear dB audio scaling"
```

---

### Task 4: After Effects 2025 Pro Motion Primitives (4 Core Upgrades + 6 Pro Tools + Pure-JS Contact-Sheet Capture)

**Files:**

- Create: `apps/pulse-ae/cep-plugin/src/png-contact-sheet.ts`
- Create: `apps/pulse-ae/cep-plugin/host/src/pro-motion.ts`
- Create: `apps/pulse-ae/cep-plugin/host/src/batch.ts`
- Modify: `apps/pulse-ae/cep-plugin/host/src/mutate.ts`
- Modify: `apps/pulse-ae/cep-plugin/host/src/entry.ts`
- Modify: `apps/pulse-ae/cep-plugin/host/src/ae-globals.d.ts`
- Modify: `apps/pulse-ae/cep-plugin/src/ae-host-adapter.ts`
- Modify: `apps/pulse-ae/cep-plugin/src/index.ts`
- Test: `apps/pulse-ae/cep-plugin/tests/pro-motion.test.ts`
- Test: `apps/pulse-ae/cep-plugin/tests/host-es3.test.ts`

**Interfaces:**

- Consumes: Task 1 upgraded & new `AE_METHODS` schemas; `compositePngOverBackground` from `@pulse/media-engine`.
- Produces:
  - `stitchPngContactSheet(frames: Array<{ png: Buffer; timeSec: number }>, options?: { columns?: number; maxTileWidth?: number }): Buffer` in `apps/pulse-ae/cep-plugin/src/png-contact-sheet.ts` (pure-JS PNG RGBA decode/nearest-or-box downsample/tile/encode via `node:zlib` with bounded `inflateSync` — zero native addons).
  - Upgraded ES3 host handlers in `host/src/mutate.ts`:
    - `handleAddLayer`: supports `camera`, `light`, `precomp`, `footage`, `NEUTRAL_TEXT` reset + `addBoxText(boxSize)`, vector `shapeSpec` (rect/ellipse/star + fill/stroke), initial `position`/`anchorPoint`/`inPoint`/`outPoint`/`threeD`.
    - `handleSetProperty`: supports 1-based numeric indices in `propertyPath`, `interp: "linear" | "bezier" | "hold" | "spring" | "bounce"` (deterministic closed-form spring/bounce expression anchored at keyframe time), and immediate `expressionError` readback.
    - `handleApplyEffect`: supports `action: "add" | "set" | "enable" | "disable" | "remove"`, inline `params` (rolling back `effect.remove()` if any param fails during `"add"`), and `.ffx` presets (`layer.applyPreset(new File(presetPath))`).
  - New ES3 host handlers in `host/src/pro-motion.ts` & `host/src/batch.ts`:
    - `handleModifyLayer` (blendMode, motionBlur, threeD, parentIndex, separateDimensions, inPoint/outPoint, reorder, duplicate, delete, comp `motionBlur`/`shutterAngle`/`bgColor`).
    - `handlePrecompose` (`comp.layers.precompose(indices, name, moveAllAttributes)`).
    - `handleStyleText` (reads `TextDocument`, sets `autoLeading = false` before `leading`, sets fill/stroke/`applyStroke = true`/font/fontSize/tracking/justification, writes back once).
    - `handleTextAnimate` (adds `ADBE Text Animator` + `ADBE Text Selector` or `ADBE Text Expressible Selector` for per-char/word/line slide/fade/scale/tracking/character-offset reveals + optional `sourceRectAtTime` clip mask).
    - `handleMaskAndMatte` (adds rect/ellipse/polygon/bezier masks + AE 23+ `layer.setTrackMatte(matteLayer, trackMatteType)`).
    - `handleBatchExecute` (single atomic `app.beginUndoGroup("Pulse: batch")` ... `try/finally { app.endUndoGroup(); }`, resolves `$stepId.layerIndex` / `$stepId.compId` references, optionally runs deterministic zero-token `reviewMotion` checks: off-screen bounds, linear-only keyframes, unison start times).
  - `AeCepHostAdapter`: handles all 6 new `AE_METHODS`, elevates `ae.batch_execute` tier if any step is destructive (`delete` layer), and implements multi-timestamp `times[]` contact-sheet capture in `CAPTURE_FRAME`.

- [ ] **Step 1: Write failing tests for AE Pro Motion primitives, rollback/undo guarantees, and pure-JS contact-sheet PNG stitching**

Create `apps/pulse-ae/cep-plugin/tests/pro-motion.test.ts` covering:

1. **Review Focus #5a (`ae_apply_effect` rollback):** applying an effect with an invalid inline parameter calls `effect.remove()` and returns `ERR_HOST_EXECUTION` without leaving an orphaned effect on the layer.
2. **Review Focus #5b (`ae_batch` undo-group integrity & `$step.id` validation):** unknown `$missing.layerIndex` fails before executing mutations; a mid-batch host error still calls `app.endUndoGroup()` inside `finally` and reports the failing step index.
3. `ae_add_layer` resets `NEUTRAL_TEXT` before applying custom `textStyle` and creates `addBoxText` when `boxSize` is provided; creates `camera` and `precomp` layers.
4. `ae_set_property` resolves numeric 1-based `propertyPath` segments, injects closed-form spring expression for `interp: "spring"`, and reports `expressionError` if AE sets one.
5. `ae_style_text` sets `autoLeading = false` BEFORE assigning `leading` and enables `applyStroke = true` when `strokeColor` is set.
6. `ae_precompose`, `ae_text_animate`, `ae_mask_and_matte`, and `ae_modify_layer` pass mocked ES3 execution via Node `vm`.
7. `stitchPngContactSheet()` tiles 4 synthetic opaque PNGs into a valid 2×2 PNG with exact expected dimensions and valid PNG signature + `IEND`.

- [ ] **Step 2: Run AE CEP plugin tests to verify failure**

Run: `pnpm --filter @pulse/ae-cep-plugin test`
Expected: FAIL.

- [ ] **Step 3: Implement `png-contact-sheet.ts`, `pro-motion.ts`, `batch.ts`, upgraded `mutate.ts`, and `AeCepHostAdapter` routing**

Keep all host files strictly ES3-safe (verified by `host/build-host.mjs`). Ensure `ae_capture_frame` still never mutates `comp.resolutionFactor`.

- [ ] **Step 4: Run build, typecheck, and tests for `@pulse/ae-cep-plugin`**

Run: `pnpm --filter @pulse/ae-cep-plugin build; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/ae-cep-plugin test }`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/pulse-ae/cep-plugin
git commit -m "feat(ae): add pro motion primitives, atomic batch execute, effect rollback, and contact-sheet capture"
```

---

### Task 5: `@pulse/ae-mcp` M3 Tool Registration & Encrypted E2E Contract Suite

**Files:**

- Modify: `apps/pulse-ae/mcp-server/src/server.ts`
- Modify: `apps/pulse-ae/mcp-server/src/index.ts`
- Test: `apps/pulse-ae/mcp-server/tests/ae-mcp.test.ts`

**Interfaces:**

- Consumes: Task 1 & Task 4 `AE_METHODS` (`MODIFY_LAYER`, `PRECOMPOSE`, `STYLE_TEXT`, `TEXT_ANIMATE`, `MASK_AND_MATTE`, `BATCH_EXECUTE`) and upgraded schemas.
- Produces: `@pulse/ae-mcp` exposing 17 AE tools (`11` upgraded M1 tools + `6` new Pro Motion tools) with native MCP `image` content blocks for both single-frame and multi-timestamp contact-sheet `ae_capture_frame` calls.

- [ ] **Step 1: Write failing tests in `apps/pulse-ae/mcp-server/tests/ae-mcp.test.ts`**

Verify:

- `listTools()` exposes all 17 AE tools (`ae_modify_layer`, `ae_precompose`, `ae_style_text`, `ae_text_animate`, `ae_mask_and_matte`, `ae_batch_execute`, plus existing 11).
- Calling `ae_batch_execute` and `ae_style_text` over the real encrypted loopback `PulsePanelServer` ↔ `PulseAgentClient` succeeds end-to-end.
- Calling `ae_capture_frame` with `times: [0, 1, 2]` returns an MCP `image` block (`image/png`) + metadata JSON.

- [ ] **Step 2: Run `@pulse/ae-mcp` tests to verify failure**

Run: `pnpm --filter @pulse/ae-mcp test`
Expected: FAIL (missing 6 new tools).

- [ ] **Step 3: Register the 6 new AE Pro Motion tools and upgraded input schemas in `apps/pulse-ae/mcp-server/src/server.ts`**

- [ ] **Step 4: Run build, typecheck, and tests for `@pulse/ae-mcp`**

Run: `pnpm --filter @pulse/ae-mcp build; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/ae-mcp test }`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/pulse-ae/mcp-server
git commit -m "feat(ae-mcp): expose M3 pro motion tools and contact-sheet vision capture"
```

---

### Task 6: `@pulse/skill-manager`, 4 Pulse-Native Skills & Deterministic Learning Extractors

**Files:**

- Create: `packages/skill-manager/package.json`
- Create: `packages/skill-manager/tsconfig.json`
- Create: `packages/skill-manager/vitest.config.ts`
- Create: `packages/skill-manager/src/catalog.ts`
- Create: `packages/skill-manager/src/installer.ts`
- Create: `packages/skill-manager/src/learning.ts`
- Create: `packages/skill-manager/src/index.ts`
- Create: `packages/skill-manager/tests/skill-manager.test.ts`
- Create: `.agents/skills/pulse-premiere-coeditor/SKILL.md`
- Create: `.agents/skills/pulse-ae-motion-craft/SKILL.md`
- Create: `.agents/skills/pulse-learn-from-project/SKILL.md`
- Create: `.agents/skills/pulse-learn-from-video/SKILL.md`
- Modify: `apps/pulse-premiere/mcp-server/package.json`
- Modify: `apps/pulse-premiere/mcp-server/src/server.ts`
- Modify: `apps/pulse-ae/mcp-server/package.json`
- Modify: `apps/pulse-ae/mcp-server/src/server.ts`
- Test: `apps/pulse-premiere/mcp-server/tests/premiere-mcp.test.ts`
- Test: `apps/pulse-ae/mcp-server/tests/ae-mcp.test.ts`

**Interfaces:**

- Consumes: `@pulse/protocol` (`SkillTargetAgent`, `SkillInstallScope`, `SkillCatalogEntry`, `SkillInstallResult`, `ProjectStyleTelemetry`, `ReferenceBreakdownTelemetry`) and `@pulse/media-engine` (`MediaProber`, `detectScenes`, `detectBeats`, `analyzeLoudness`).
- Produces:
  - `listAvailableSkills(skillsRoot: string): Promise<SkillCatalogEntry[]>` (parses YAML frontmatter from `<skillsRoot>/*/SKILL.md`, never reads `docs/reference-skills/`).
  - `installSkills(options: InstallSkillsOptions): Promise<SkillInstallResult>` (`targets: SkillTargetAgent[]`, `scope: "project" | "user"` defaulting to `"project"`, `projectRoot`, `userHomeDir?`, `skillNames?`, `overwrite?`, `dryRun?`). Target project paths:
    - `claude` → `<projectRoot>/.claude/skills/<name>/`
    - `antigravity` → `<projectRoot>/.agents/skills/<name>/`
    - `codex` → `<projectRoot>/.agents/skills/<name>/`
    - `user` scope ONLY allowed when `scope === "user" && allowUserScope === true`.
  - `extractPremiereProjectStyle(projectState, timelineState, clipEffectSnapshots): ProjectStyleTelemetry` (pure deterministic extraction: average shot length, cut rhythm, effect frequency, track layout, marker density).
  - `extractAeProjectStyle(projectState, compDetail, layerPropertySnapshots): ProjectStyleTelemetry` (pure deterministic extraction: comp presets, layer composition, effect `matchName` frequencies, expression usage).
  - `extractReferenceBreakdown(mediaPath, mediaServices): Promise<ReferenceBreakdownTelemetry>` (pure deterministic wrapper combining `probe`, `detectScenes`, `detectBeats`, `analyzeLoudness` into structured JSON — zero external LLM API keys).
  - MCP tools wired:
    - `@pulse/premiere-mcp`: `premiere_extract_project_style`, `media_extract_reference_breakdown` (total 30 tools).
    - `@pulse/ae-mcp`: `ae_extract_project_style` (total 18 tools).
  - 4 clean-room MIT `SKILL.md` files under `.agents/skills/pulse-*/` documenting exact Pulse MCP tool names, workflows, and verification rules.

- [ ] **Step 1: Write failing tests for `@pulse/skill-manager` catalog, scope safety, and learning extractors**

Create `packages/skill-manager/tests/skill-manager.test.ts`:

1. `listAvailableSkills()` discovers all skills in `.agents/skills/` including the 4 `pulse-*` skills and contains ZERO entries from `docs/reference-skills/`.
2. **Review Focus #2 (no global pollution):** `installSkills({ scope: "project", targets: ["claude", "antigravity", "codex"], projectRoot: tempProj, userHomeDir: fakeHome })` installs cleanly inside `tempProj` and verifies `fakeHome` remains completely untouched; passing `scope: "user"` without `allowUserScope: true` throws `PulseError("ERR_PERMISSION_DENIED")`; skill names containing `..` or path separators are rejected.
3. `extractPremiereProjectStyle()` and `extractAeProjectStyle()` produce valid `ProjectStyleTelemetrySchema` JSON with accurate shot-length stats and effect histograms.
4. `extractReferenceBreakdown()` produces valid `ReferenceBreakdownTelemetrySchema` using injected mock media services without requiring any API key.

- [ ] **Step 2: Run `@pulse/skill-manager` tests to verify failure**

Run: `pnpm install; pnpm --filter @pulse/skill-manager test`
Expected: FAIL.

- [ ] **Step 3: Implement `packages/skill-manager`, author the 4 `pulse-*` `SKILL.md` files, and wire learning tools into `@pulse/premiere-mcp` & `@pulse/ae-mcp`**

- [ ] **Step 4: Run build, typecheck, and tests across `skill-manager`, `premiere-mcp`, and `ae-mcp`**

Run: `pnpm --filter @pulse/skill-manager build; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/skill-manager test }; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/premiere-mcp test }; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/ae-mcp test }`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/skill-manager .agents/skills/pulse-* apps/pulse-premiere/mcp-server apps/pulse-ae/mcp-server pnpm-lock.yaml
git commit -m "feat(skills): add @pulse/skill-manager, 4 Pulse-native skills, and deterministic learning extractors"
```

---

### Task 7: `tools/installer` (`@pulse/cli` — `pulse setup`, `pulse pair`, `pulse doctor`, `pulse skills`) & Safe MCP Auto-Config

**Files:**

- Create: `tools/installer/package.json`
- Create: `tools/installer/tsconfig.json`
- Create: `tools/installer/vitest.config.ts`
- Create: `tools/installer/src/paths.ts`
- Create: `tools/installer/src/mcp-config.ts`
- Create: `tools/installer/src/cep-deploy.ts`
- Create: `tools/installer/src/commands/setup.ts`
- Create: `tools/installer/src/commands/pair.ts`
- Create: `tools/installer/src/commands/doctor.ts`
- Create: `tools/installer/src/commands/skills.ts`
- Create: `tools/installer/src/cli.ts`
- Create: `tools/installer/src/index.ts`
- Create: `tools/installer/tests/mcp-config.test.ts`
- Create: `tools/installer/tests/cli-commands.test.ts`

**Interfaces:**

- Consumes: `@pulse/protocol`, `@pulse/security` (`decryptPairingBundle`, `WindowsDpapiSecretStore`, `PulseAgentClient`, `DEFAULT_PORTS`), `@pulse/skill-manager` (`listAvailableSkills`, `installSkills`).
- Produces:
  - Executable CLI `pulse` (`tools/installer/dist/cli.js`):
    - `pulse setup [--app premiere|ae|all] [--clients claude,antigravity,codex] [--scope project|user] [--project-dir <dir>] [--symlink] [--no-debug-mode] [--dry-run]`:
      1. Deploys built CEP 12 extensions (`com.pulse.premiere`, `com.pulse.ae`) into OS CEP extensions dir.
      2. On Windows (unless `--no-debug-mode` or `--dry-run`), sets `HKCU\Software\Adobe\CSXS.11` and `CSXS.12` `PlayerDebugMode = "1"` (`REG_SZ`) via `reg.exe` (`shell: false`).
      3. Atomically merges `pulse-premiere` and `pulse-ae` `stdio` MCP entries (`command: process.execPath`, `args: [<abs>/dist/cli.js, "--client-id", "<agent>"]`) into target MCP config files (Claude `.mcp.json`, Antigravity `.antigravity/mcp.json` or user config when `--scope user`, Codex `.codex/config.toml` or `~/.codex/config.toml` when `--scope user`) with `.bak` backup.
      4. Installs Pulse skills via `@pulse/skill-manager` (`scope: "project"` by default).
    - `pulse pair --app premiere|ae --client-id <id> --key <pulse-pair-v1.*> --pin <6-digits> [--verify]`:
      - Decrypts pairing key with PIN via `@pulse/security`, persists secret into `SecretStore`, optionally runs `health_check` against live panel, NEVER prints raw secret material to stdout/stderr.
    - `pulse doctor [--json]`:
      - Non-mutating health check returning structured checks for: Node.js `>=20`, Premiere Pro 2025 & After Effects 2025 install dirs, deployed CEP extensions (`manifest.xml`, `panel-runtime.cjs`, host `.jsx`), Windows `CSXS.11`/`CSXS.12` `PlayerDebugMode`, `ffmpeg` & `ffprobe` (with exact `winget install Gyan.FFmpeg` hint when absent), optional Python `faster-whisper`, live `endpoints.json`, paired DPAPI client slot names (names only), and MCP config presence.
    - `pulse skills list` / `pulse skills install [--target ...] [--scope project|user] [--project-dir ...]`.

- [ ] **Step 1: Write failing tests for safe MCP JSON/TOML merging, `setup`, `pair`, `doctor`, and `skills` CLI commands**

Create `tools/installer/tests/mcp-config.test.ts` and `tools/installer/tests/cli-commands.test.ts`:

1. **Review Focus #3 (safe MCP config merge):**
   - Merging into an existing `.mcp.json` preserves unrelated MCP servers verbatim, creates `.mcp.json.bak`, updates only `pulse-premiere`/`pulse-ae`, and is idempotent on repeat runs.
   - Merging into an existing Codex `config.toml` preserves unrelated `[mcp_servers.*]` sections and top-level keys verbatim without duplicating `[mcp_servers.pulse-premiere]`.
   - Corrupt/invalid JSON in `.mcp.json` throws a descriptive error and leaves the original file completely unmodified.
2. **Review Focus #2 (no global writes by default):** `runSetup({ scope: "project", dryRun: false, ... })` writes MCP configs & skills strictly inside `tempProjectDir` and never touches `fakeHomeDir`.
3. `runPair()` decrypts a real `createPairingBundle()` payload with the 6-digit PIN, writes to injected `InMemorySecretStore`, and guarantees the returned output string contains ZERO occurrences of the raw hex/base64 secret.
4. `runDoctor()` returns structured JSON checks with actionable `winget install Gyan.FFmpeg` hint when `ffmpeg` is absent, and never mutates disk or registry.

- [ ] **Step 2: Run `@pulse/cli` tests to verify failure**

Run: `pnpm install; pnpm --filter @pulse/cli test`
Expected: FAIL.

- [ ] **Step 3: Implement `tools/installer` modules (`paths.ts`, `mcp-config.ts`, `cep-deploy.ts`, `commands/*.ts`, `cli.ts`)**

Use atomic write (`write temp` → `copy backup` → `rename`) in `mcp-config.ts`, `execFile` (`shell: false`) for `reg.exe` / `which` / `where`, and pure TypeScript CLI argument parsing (zero heavy CLI framework bloat).

- [ ] **Step 4: Run build, typecheck, and tests for `@pulse/cli`**

Run: `pnpm --filter @pulse/cli build; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/cli test }`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add tools/installer pnpm-lock.yaml
git commit -m "feat(cli): add @pulse/cli with pulse setup, pair, doctor, skills, and safe MCP auto-config"
```

---

### Task 8: Documentation, Master Roadmap Update & Full Monorepo Verification

**Files:**

- Create: `docs/guides/m3-cli-and-coeditor-guide.md`
- Modify: `docs/superpowers/plans/2026-12-27-pulse-master-roadmap.md`
- Modify: `README.md`

**Interfaces:**

- Consumes: All 10 workspace packages (`@pulse/protocol`, `@pulse/security`, `@pulse/media-engine`, `@pulse/panel-ui`, `@pulse/skill-manager`, `@pulse/ae-cep-plugin`, `@pulse/ae-mcp`, `@pulse/premiere-cep-plugin`, `@pulse/premiere-mcp`, `@pulse/cli`).
- Produces: Updated user-facing Quick Start (`pulse setup` / `pulse doctor` / `pulse pair` / `pulse skills install`), Premiere Co-Editor & AE Pro Motion guide, and green monorepo verification across all 10 packages.

- [ ] **Step 1: Write `docs/guides/m3-cli-and-coeditor-guide.md` and update `README.md` + Master Roadmap**

Document exact CLI commands, Premiere MOGRT/Effects/LUT scanning + live selection workflow, AE Pro Motion Primitives + contact-sheet review loop, and local-only skill installation guarantees.

- [ ] **Step 2: Run full monorepo verification gate**

Run:

```powershell
pnpm build
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
```

Expected: All 10 workspace packages build, typecheck, lint, format-check, and pass 100% of Vitest tests with zero errors.

- [ ] **Step 3: Smoke-check `pulse doctor --json` locally**

Run: `node tools/installer/dist/cli.js doctor --json`
Expected: Exits `0` (or structured warning code if optional FFmpeg/Whisper is absent) and outputs valid JSON reporting real Windows 11 Premiere Pro 2025, After Effects 2025, deployed CEP extensions, CSXS debug flags, and paired DPAPI client names (with zero secret values).

- [ ] **Step 4: Commit**

```bash
git add docs/guides/m3-cli-and-coeditor-guide.md docs/superpowers/plans/2026-12-27-pulse-master-roadmap.md README.md
git commit -m "docs(m3): add CLI & co-editor guide and update roadmap for Milestone 3"
```
