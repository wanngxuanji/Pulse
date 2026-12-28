# Milestone 4 — Realtime Co-Editor Polish, Video Vision, Live Panel UI, macOS Support & v1.0.0 Release Readiness Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Elevate Pulse into a true realtime co-editor with in-place active-sequence editing (silent `_Pulse_Backups` snapshots), short-clip video preview capture (`premiere_capture_clip` and `ae_capture_clip` with filmstrip fallback), a live Context strip inside `@pulse/panel-ui`, full macOS Keychain/CEP parity, and v1.0.0 open-source security/community release readiness.

**Architecture:** Extend `@pulse/protocol` with video-clip capture and `LiveContextSummary` schemas; upgrade Premiere/AE hosts and MCP servers (`31` Premiere tools, `20` AE tools) to edit active timelines in place with bounded `_Pulse_Backups` and capture short `.mp4` + filmstrip previews; add a non-blocking idle context poller and calm graphite `LiveContextBar` to `@pulse/panel-ui`; add `MacOsKeychainSecretStore` + `createPlatformSecretStore` + macOS CEP deploy/doctor support; and ship `SECURITY.md`, automated threat-model audit tests, contributor/GitHub templates, and Changesets release config.

**Tech Stack:** TypeScript 5.9 (strict ESM), Node.js `>=20`, React 19, Zod, Vitest 3, esbuild (TS→ES3 ExtendScript), Vite 7 (Chrome 99 IIFE CEP 12), pure-JS PNG contact sheet (`node:zlib`), `@modelcontextprotocol/sdk`, Windows DPAPI + macOS Keychain (`security`), Changesets.

**Spec:** [2026-12-27-pulse-architecture-design.md](file:///d:/Code%20Project/Pulse/docs/superpowers/specs/2026-12-27-pulse-architecture-design.md) and [reference-architecture-notes.md](file:///d:/Code%20Project/Pulse/docs/reference-architecture-notes.md)

## Global Constraints

- **Zero native addons (`node-gyp`):** All 10 workspace packages must build and test cleanly on Node 20–24 across `windows-latest`, `ubuntu-latest`, and `macos-latest` without native C++ compilation.
- **Strict ES3 ExtendScript bundles:** All host code in `apps/pulse-premiere/cep-plugin/host/` and `apps/pulse-ae/cep-plugin/host/` must pass their `build-host.mjs` ES3/ES5-method guards.
- **Unslopped Dark Graphite UI:** New `@pulse/panel-ui` elements (`LiveContextBar` + quick actions) must strictly match the existing `#0f0f10` / `#141416` / `#1c1c1f` graphite tokens, `#4cc38a` single accent, sentence case weight 400–500, `tabular-nums` timecodes, and zero neon glow or ALL-CAPS shouting.
- **In-place co-editor default:** Premiere co-editor skills and `_Pulse_Backups` checkpoints must preserve the editor's active sequence focus — never auto-switch tabs or spawn user-visible duplicate sequences unless explicitly requested.
- **Zero global config pollution by default & zero secret leakage:** Never write to `~/.claude`, `~/.gemini`, `~/.codex`, or `~/.agents` unless `--scope user` is explicitly supplied; never pass raw secrets to shell strings or log secrets/DPAPI/Keychain payloads.
- **Quality gate:** `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, and `pnpm test` must pass 100% across all 10 packages.

## Review Focus

1. **`premiere_capture_clip` In/Out restoration & partial-file cleanup:** If `seq.exportAsMediaDirect` throws, returns false, or times out, the host MUST restore the sequence's original In and Out points in `finally`, delete any partial temp `.mp4`, and degrade cleanly to filmstrip fallback when `allowFilmstripFallback` is enabled.
2. **`ae_capture_clip` unsaved project / missing `aerender` resilience:** When the AE project has never been saved (`app.project.file === null`) or `aerender` is unavailable/OOM (`code: 19969`), `ae_capture_clip` must retry software rendering once on GPU OOM and fall back cleanly to a pure-JS PNG filmstrip (`mode: "filmstrip_fallback"`) with an explicit warning instead of crashing or leaking temp files.
3. **Panel Live Context polling isolation & lifecycle safety:** Polling `get_live_context` in `PremierePanelRuntime` and `AePanelRuntime` MUST bypass the visible Action Log (zero log spam), skip ticks while an RPC/poll is already in flight or the panel is locked, never throw unhandled promise rejections, and clear its timer deterministically on `stop()`.
4. **`MacOsKeychainSecretStore` security & `errSecItemNotFound` parity:** Must invoke `/usr/bin/security` via `execFile` (`shell: false`, never shell interpolation), map exit code `44` (`errSecItemNotFound`) to `null` / `false` matching `WindowsDpapiSecretStore`, redact any secret bytes from errors, and keep `listAgentIds` isolated per `PulseAppId`.
5. **Parent-symlink escape on project-scope MCP setup & threat-model regression coverage:** `pulse setup --scope project` must validate `realpath` containment of MCP config parent directories (blocking `.codex` or `.antigravity` symlinked outside `projectDir`), and the threat-model audit test must verify every security boundary in `@pulse/security` directly.

---

### Task 1: `@pulse/protocol` M4 Contracts (Video Clip Capture, AE Live Context, `_Pulse_Backups`, Shared `LiveContextSummary`)

**Files:**

- Modify: `packages/protocol/src/premiere.ts`
- Modify: `packages/protocol/src/ae.ts`
- Create: `packages/protocol/src/live-context.ts`
- Modify: `packages/protocol/src/index.ts`
- Test: `packages/protocol/tests/m4-contracts.test.ts`

**Interfaces:**

- Consumes: existing `TICKS_RE`, `PremiereSequenceSummarySchema`, `AeCompSummarySchema`, `AeLayerSummarySchema`, `LoudnessReportSchema` in `packages/protocol/src/`.
- Produces:
  - In `packages/protocol/src/live-context.ts`:
    - `LiveContextSummarySchema`: `{ app: PulseAppIdSchema, hasActiveTarget: z.boolean(), targetName: z.string().nullable(), timecode: z.string().nullable(), playheadSec: z.number().finite().nonnegative().nullable(), selectionCount: z.number().int().nonnegative(), selectionLabels: z.array(z.string()).max(10), updatedAt: z.number().int().nonnegative() }` (`.strict()`).
  - In `packages/protocol/src/premiere.ts`:
    - `PREMIERE_METHODS`: adds `CAPTURE_CLIP: "premiere.capture_clip"`.
    - Backward-compatible optional fields on `PremiereCheckpointCreateParamsSchema`: `backupBinName: z.string().trim().min(1).max(64).optional()` (host defaults to `"_Pulse_Backups"`), `maxBackups: z.number().int().min(1).max(50).optional()` (host defaults to `10`); optional fields on `PremiereCheckpointSequenceResultSchema` (`create` branch): `backupBinPath: z.string().optional()`, `prunedCount: z.number().int().nonnegative().optional()`.
    - `CaptureClipQaSummarySchema`: `{ hasBlackFrames: z.boolean(), blackFrameCount: z.number().int().nonnegative(), isClipping: z.boolean().nullable(), integratedLufs: z.number().finite().nullable(), truePeakDbtp: z.number().finite().nullable() }` (`.strict()`).
    - `PremiereCaptureClipParamsSchema`: `{ sequenceId?, startSec: z.number().finite().nonnegative().optional(), endSec: z.number().finite().positive().optional(), durationSec: z.number().finite().positive().max(30).default(5), presetPath?: absolute .epr path, includeFilmstrip: z.boolean().default(true), filmstripCount: z.number().int().min(2).max(9).default(6), allowFilmstripFallback: z.boolean().default(true), outputPath?: string }` (`.strict()` + refine `endSec > startSec` and span `<= 30s`).
    - `PremiereCaptureClipResultSchema`: `{ sequenceName, mode: z.enum(["mp4", "filmstrip_fallback"]), startSec, endSec, durationSec, width, height, clipPath: z.string().nullable(), mimeType: z.enum(["video/mp4", "image/png"]), byteLength: z.number().int().positive(), filmstrip?: { mimeType: z.literal("image/png"), base64: z.string().min(1), width: z.number().int().positive(), height: z.number().int().positive(), times: z.array(z.number().finite()).min(1).max(9), byteLength: z.number().int().positive() }, qa?: CaptureClipQaSummarySchema, warnings: z.array(z.string()).default([]) }` (`.strict()`).
  - In `packages/protocol/src/ae.ts`:
    - `AE_METHODS`: adds `GET_LIVE_CONTEXT: "ae.get_live_context"`, `CAPTURE_CLIP: "ae.capture_clip"`.
    - `AeSelectedLayerRefSchema`, `AeGetLiveContextParamsSchema`, `AeGetLiveContextResultSchema` (`hasActiveComp`, `comp`, `playheadSec`, `timecode`, `workAreaStartSec`, `workAreaDurationSec`, `selectedLayers[]`).
    - `AeCaptureClipParamsSchema` (`compId?`, `compName?`, `startSec?`, `endSec?`, `durationSec` default `5` max `30`, `includeFilmstrip` default `true`, `filmstripCount` `2..9` default `6`, `allowFilmstripFallback` default `true`, `outputPath?`, `preferSoftwareFallback` default `true`) and `AeCaptureClipResultSchema` (same canonical video+filmstrip+QA envelope as Premiere, with `compName`, `usedSoftwareFallback: z.boolean()`).
  - Re-export all new schemas and types from `packages/protocol/src/index.ts`.

- [ ] **Step 1: Write failing protocol contract tests in `packages/protocol/tests/m4-contracts.test.ts`**

Test valid payloads, defaults, `.strict()` unknown-key rejections, `endSec <= startSec` / `> 30s` span rejections, `filmstripCount` bounds (`2..9`), non-`.epr` `presetPath` rejection, `LiveContextSummarySchema`, `AeGetLiveContextResultSchema`, and backward-compatibility of existing M1/M2/M3 `PremiereCheckpointCreateParamsSchema` and method tests.

- [ ] **Step 2: Run protocol tests to verify RED**

Run: `pnpm --filter @pulse/protocol test`
Expected: FAIL on missing M4 exports.

- [ ] **Step 3: Implement schemas in `packages/protocol/src/{live-context,premiere,ae,index}.ts`**

Keep every existing M0–M3 schema 100% backward-compatible.

- [ ] **Step 4: Build, typecheck, test, and lint `@pulse/protocol`**

Run: `pnpm --filter @pulse/protocol build; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/protocol typecheck }; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/protocol test }; if ($LASTEXITCODE -eq 0) { pnpm lint }`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol
git commit -m "feat(protocol): add M4 video clip capture, AE live context, and LiveContextSummary contracts"
```

---

### Task 2: Premiere Silent `_Pulse_Backups` Checkpointing, `premiere_capture_clip` Video Vision & Co-Editor Skill Update

**Files:**

- Modify: `apps/pulse-premiere/cep-plugin/host/src/checkpoint.ts`
- Modify: `apps/pulse-premiere/cep-plugin/host/src/vision.ts`
- Modify: `apps/pulse-premiere/cep-plugin/host/src/entry.ts`
- Modify: `apps/pulse-premiere/cep-plugin/host/src/premiere-globals.d.ts`
- Create: `apps/pulse-premiere/cep-plugin/src/png-filmstrip.ts` (or export shared pure-JS PNG filmstrip stitcher cleanly without cross-app dependency; zero native addons)
- Modify: `apps/pulse-premiere/cep-plugin/src/premiere-host-adapter.ts`
- Modify: `apps/pulse-premiere/mcp-server/src/tools.ts`
- Modify: `.agents/skills/pulse-premiere-coeditor/SKILL.md`
- Test: `apps/pulse-premiere/cep-plugin/tests/capture-clip.test.ts`
- Test: `apps/pulse-premiere/mcp-server/tests/premiere-mcp-tools.test.ts`

**Interfaces:**

- Consumes: Task 1 `PREMIERE_METHODS.CAPTURE_CLIP`, `PremiereCaptureClipParamsSchema`/`ResultSchema`, upgraded `PremiereCheckpointCreateParamsSchema`/`ResultSchema`; `@pulse/media-engine` (`FfmpegRunner`, `compositePngOverBackground`, `analyzeLoudness`, `detectBlackFrames`).
- Produces:
  - Upgraded `handleCheckpointSequence(create)` in `host/src/checkpoint.ts`: finds or creates `_Pulse_Backups` bin (configurable via `backupBinName`), moves cloned sequence's `ProjectItem` into `_Pulse_Backups` via `projectItem.moveBin(backupBin)`, prunes oldest `[checkpoint]` items in that bin beyond `maxBackups` (default `10`), and re-activates `origSeq` via `project.openSequence(origId)` so editor focus stays on the active sequence.
  - ES3 `handleCaptureClip` in `host/src/vision.ts`:
    - Saves original `seq.getInPoint()` / `seq.getOutPoint()` before mutating them.
    - Inside `try { ... } finally { /* ALWAYS restore original In/Out points */ }`: sets In/Out to `[startSec, endSec]` and calls `seq.exportAsMediaDirect(outputPath, presetPath, 1 /* ENCODE_IN_TO_OUT */)`.
    - Returns `{ exported, outputPath, startSec, endSec, width, height, sequenceName, warnings }`.
  - Node-side `PremiereCepHostAdapter` for `PREMIERE_METHODS.CAPTURE_CLIP` (tier `"read"`, timeout `DEFAULT_CAPTURE_CLIP_TIMEOUT_MS = 90_000`):
    - Auto-discovers a lightweight H.264 `.epr` preset from Premiere/AME preset dirs when `presetPath` is omitted (overridable via `defaultPreviewPresetPath` option for hermetic tests).
    - Writes temp preview MP4 into `os.tmpdir()/pulse-previews/` (auto-pruned to last 20 previews) or explicit `outputPath`.
    - If `exportAsMediaDirect` succeeds and output file exists & is non-empty: optionally runs non-fatal `@pulse/media-engine` FFmpeg QA (`blackdetect` + `loudnorm`) when `ffmpeg` is available, optionally captures a compact `filmstripCount`-frame PNG contact sheet (`includeFilmstrip: true`), and returns `mode: "mp4"` with `clipPath` + `filmstrip` + `qa`.
    - **Review Focus #1:** If no `.epr` preset exists or `exportAsMediaDirect` throws/produces empty file: deletes any partial temp `.mp4`, verifies In/Out were restored, and if `allowFilmstripFallback: true` captures & stitches a `filmstripCount`-frame opaque PNG filmstrip returning `mode: "filmstrip_fallback"` + warning; if `allowFilmstripFallback: false`, throws `PulseError("ERR_HOST_EXECUTION", ...)`.
  - `@pulse/premiere-mcp`: registers `premiere_capture_clip` (`31` total tools = `23` Premiere + `8` Media/SFX), returning both JSON metadata (including `clipPath` for Antigravity video+audio playback) AND native MCP `image` block for the filmstrip PNG when present.
  - Updates `.agents/skills/pulse-premiere-coeditor/SKILL.md`: adds explicit rule **"Always edit the user's active sequence in place (create silent `_Pulse_Backups` checkpoint, never create/switch to a new sequence unless asked)"** and documents `premiere_capture_clip` for verifying motion pacing and audio/SFX sync.

- [ ] **Step 1: Write failing tests in `apps/pulse-premiere/cep-plugin/tests/capture-clip.test.ts` and update `apps/pulse-premiere/mcp-server/tests/premiere-mcp-tools.test.ts`**

Cover:

1. Silent `_Pulse_Backups` bin creation, `moveBin`, pruning oldest beyond `maxBackups: 2`, and `openSequence(origId)` focus restoration.
2. **Review Focus #1:** `premiere_capture_clip` saves & restores sequence In/Out points in `finally` both on success AND when `exportAsMediaDirect` throws; removes partial temp `.mp4` on failure; falls back cleanly to `mode: "filmstrip_fallback"` with valid stitched PNG when no preset or export fails; throws when `allowFilmstripFallback: false`.
3. Happy-path `mode: "mp4"` returning `clipPath`, `byteLength`, `filmstrip` PNG, and optional QA stats.
4. `@pulse/premiere-mcp` exposes `31` tools including `premiere_capture_clip` returning MCP `image` block + `clipPath` JSON.

- [ ] **Step 2: Run Premiere tests to verify RED**

Run: `pnpm --filter @pulse/premiere-cep-plugin --filter @pulse/premiere-mcp test`
Expected: FAIL.

- [ ] **Step 3: Implement `_Pulse_Backups` checkpoint upgrade, `handleCaptureClip`, `png-filmstrip.ts`, adapter routing, MCP tool, and skill doc update**

Keep all ES3 host code strictly compliant with `host/build-host.mjs`.

- [ ] **Step 4: Build, typecheck, test, and lint Premiere packages**

Run: `pnpm --filter @pulse/premiere-cep-plugin build; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/premiere-mcp build }; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/premiere-cep-plugin --filter @pulse/premiere-mcp test }; if ($LASTEXITCODE -eq 0) { pnpm lint }`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/pulse-premiere .agents/skills/pulse-premiere-coeditor/SKILL.md
git commit -m "feat(premiere): add silent _Pulse_Backups pruning, premiere_capture_clip video vision, and in-place co-editor rules"
```

---

### Task 3: After Effects `ae_get_live_context`, `ae_capture_clip` (`aerender` + Filmstrip Fallback) & `@pulse/ae-mcp`

**Files:**

- Modify: `apps/pulse-ae/cep-plugin/host/src/introspect.ts`
- Modify: `apps/pulse-ae/cep-plugin/host/src/entry.ts`
- Modify: `apps/pulse-ae/cep-plugin/host/src/ae-globals.d.ts`
- Create: `apps/pulse-ae/cep-plugin/src/aerender-runner.ts`
- Modify: `apps/pulse-ae/cep-plugin/src/ae-host-adapter.ts`
- Modify: `apps/pulse-ae/cep-plugin/src/index.ts`
- Modify: `apps/pulse-ae/mcp-server/src/tools.ts`
- Modify: `.agents/skills/pulse-ae-motion-craft/SKILL.md`
- Test: `apps/pulse-ae/cep-plugin/tests/ae-capture-clip.test.ts`
- Test: `apps/pulse-ae/mcp-server/tests/ae-mcp-tools.test.ts`

**Interfaces:**

- Consumes: Task 1 `AE_METHODS.GET_LIVE_CONTEXT`, `AE_METHODS.CAPTURE_CLIP`, `AeGetLiveContextParamsSchema`/`ResultSchema`, `AeCaptureClipParamsSchema`/`ResultSchema`; existing `stitchPngContactSheet` in `apps/pulse-ae/cep-plugin/src/png-contact-sheet.ts`.
- Produces:
  - ES3 `handleGetLiveContext(params)` in `apps/pulse-ae/cep-plugin/host/src/introspect.ts`: returns active comp summary (`comp` or `null`), current `playheadSec` (`comp.time`), `timecode` (`HH:MM:SS:FF`), `workAreaStartSec`, `workAreaDurationSec`, `projectPath` (`app.project.file ? app.project.file.fsName : null`), and `selectedLayers[]` (`index`, `name`, `layerType`).
  - `apps/pulse-ae/cep-plugin/src/aerender-runner.ts`:
    - `export async function runAerenderClip(options: AerenderClipOptions): Promise<AerenderClipResult>` — spawns `aerender` via `execFile` (`shell: false`, Windows `taskkill /T /F` on timeout, bounded stdout/stderr `1 MiB`), passes explicit `-project`, `-comp`, `-s`, `-e`, `-output` (plus optional `-RStemplate`/`-OMtemplate`), detects GPU OOM (`19969` or `"GPU"`/`"OpenCL"`/`"CUDA"` render failure) and retries once with software flags (`-mfr OFF`) when `preferSoftwareFallback: true`, optionally transcodes/inspects via FFmpeg if `ffmpeg` is available and output is non-MP4.
    - `export function resolveDefaultAerenderPath(platform?, env?)`: locates `aerender.exe` on Windows (`C:\Program Files\Adobe\Adobe After Effects 2025\Support Files\aerender.exe`) and `aerender` on macOS (`/Applications/Adobe After Effects 2025/aerender`).
  - `AeCepHostAdapter` handles `AE_METHODS.GET_LIVE_CONTEXT` (`"read"`) and `AE_METHODS.CAPTURE_CLIP` (`"read"`, timeout `90_000`):
    - **Review Focus #2:** If the AE project is unsaved (`projectPath === null`), `aerender` binary is not found, or `aerender` fails after software retry, deletes any partial temp output and falls back cleanly to capturing `filmstripCount` undo-safe frames stitched via `stitchPngContactSheet()` (`mode: "filmstrip_fallback"`) with an explicit warning (or throws when `allowFilmstripFallback: false`).
  - `@pulse/ae-mcp`: registers `ae_get_live_context` and `ae_capture_clip` (`20` total tools), returning `clipPath` JSON + native MCP `image` filmstrip block when present.
  - Updates `.agents/skills/pulse-ae-motion-craft/SKILL.md` to reference `ae_get_live_context` and `ae_capture_clip`.

- [ ] **Step 1: Write failing tests in `apps/pulse-ae/cep-plugin/tests/ae-capture-clip.test.ts` and update `apps/pulse-ae/mcp-server/tests/ae-mcp-tools.test.ts`**

Cover:

1. `ae_get_live_context` returns active comp, playhead `timecode`, work area, and `selectedLayers[]` (plus `hasActiveComp: false` when no comp is open).
2. `runAerenderClip` invokes `aerender` via `shell: false` with exact `-s`/`-e` frame bounds; detects `code: 19969` GPU OOM and retries once in software mode (`usedSoftwareFallback: true`).
3. **Review Focus #2:** Unsaved AE project (`projectPath: null`) or missing `aerender` binary cleanly falls back to `mode: "filmstrip_fallback"` with valid stitched PNG + warning (and throws `ERR_HOST_EXECUTION` when `allowFilmstripFallback: false`), leaving zero partial temp files.
4. `@pulse/ae-mcp` exposes `20` tools including `ae_get_live_context` and `ae_capture_clip`.

- [ ] **Step 2: Run AE tests to verify RED**

Run: `pnpm --filter @pulse/ae-cep-plugin --filter @pulse/ae-mcp test`
Expected: FAIL.

- [ ] **Step 3: Implement ES3 `handleGetLiveContext`, `aerender-runner.ts`, adapter wiring, MCP registration, and skill doc update**

- [ ] **Step 4: Build, typecheck, test, and lint AE packages**

Run: `pnpm --filter @pulse/ae-cep-plugin build; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/ae-mcp build }; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/ae-cep-plugin --filter @pulse/ae-mcp test }; if ($LASTEXITCODE -eq 0) { pnpm lint }`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/pulse-ae .agents/skills/pulse-ae-motion-craft/SKILL.md
git commit -m "feat(ae): add ae_get_live_context, ae_capture_clip with aerender software fallback, and MCP tools"
```

---

### Task 4: `@pulse/panel-ui` Unslopped Live Context Bar + Quick Actions & Non-Blocking Live Polling in PR/AE Panels

**Files:**

- Modify: `packages/panel-ui/src/types.ts`
- Create: `packages/panel-ui/src/components/LiveContextBar.tsx`
- Modify: `packages/panel-ui/src/components/PanelShell.tsx`
- Modify: `packages/panel-ui/src/components/PulsePanelApp.tsx` (or `packages/panel-ui/src/index.ts` — inspect exact root component location)
- Modify: `packages/panel-ui/src/styles/tokens.css`
- Modify: `apps/pulse-premiere/cep-plugin/src/panel-runtime.ts`
- Modify: `apps/pulse-premiere/cep-plugin/src/App.tsx`
- Modify: `apps/pulse-ae/cep-plugin/src/panel-runtime.ts`
- Modify: `apps/pulse-ae/cep-plugin/src/App.tsx`
- Test: `packages/panel-ui/tests/panel-ui.test.tsx`
- Test: `apps/pulse-premiere/cep-plugin/tests/premiere-panel-runtime.test.ts`
- Test: `apps/pulse-ae/cep-plugin/tests/panel-runtime.test.ts`

**Interfaces:**

- Consumes: Task 1 `LiveContextSummary` from `@pulse/protocol`; `PREMIERE_METHODS.GET_LIVE_CONTEXT`, `AE_METHODS.GET_LIVE_CONTEXT`.
- Produces:
  - `LiveContextBar` component in `packages/panel-ui/src/components/LiveContextBar.tsx`:
    - Props: `{ app: PulseAppId, context: LiveContextSummary | null, isRefreshing?: boolean, onRefresh?: () => void | Promise<void>, onQuickAction?: () => void | Promise<void>, quickActionLabel?: string }`.
    - Calm dark-graphite bar (`--pulse-surface`, `1px solid var(--pulse-border)`, `border-radius: var(--pulse-radius-md)`, zero glow/gradients/ALL-CAPS):
      - Row 1: active target name (`Sequence` / `Comp` or `"No active sequence"` / `"No active comp"`) + monospace `tabular-nums` timecode (`00:00:04:12`).
      - Row 2: concise selection summary (`"2 selected · Clip A, Clip B"` or `"No selection"`) + 2 subtle `pulse-btn--sm pulse-btn--ghost` quick actions (`Refresh` and `Snapshot` on Premiere / `Undo` on AE).
  - Optional props on `PulsePanelProps` & `PanelShellProps`: `liveContext?: LiveContextSummary | null`, `isRefreshingContext?: boolean`, `onRefreshContext?: () => void | Promise<void>`, `onQuickAction?: () => void | Promise<void>`, `quickActionLabel?: string` (all optional so existing M1/M2 callers stay 100% backward-compatible).
  - `PremierePanelRuntime` & `AePanelRuntime`:
    - Options add `liveContextPollMs?: number` (default `1500`; `0` disables background polling for deterministic tests).
    - Snapshot adds `liveContext: LiveContextSummary | null` and `isRefreshingContext: boolean`.
    - Methods add `refreshLiveContext(): Promise<LiveContextSummary | null>` and (on Premiere) `createCheckpoint(label?: string): Promise<void>`.
    - **Review Focus #3:** Internal `refreshLiveContext()` calls `this.adapter.execute(...)` directly with `{ clientId: "panel-ui", tier: "read" }` (NEVER pushes into `actionLogs`!), guards with an `inFlight` boolean so ticks never overlap, pauses when `locked || !running`, swallows transient host errors into `liveContext` gracefully (no unhandled rejection), triggers an immediate refresh right after any mutating RPC finishes, and clears `setInterval` deterministically in `stop()`.
  - Both `App.tsx` files wire `liveContext`, `isRefreshingContext`, `onRefreshContext`, and `onQuickAction` (`Snapshot` → `createCheckpoint("panel")` on Premiere; `Undo` → `undoLast()` on AE).

- [ ] **Step 1: Write failing UI & runtime polling tests**

Add tests in:

- `packages/panel-ui/tests/panel-ui.test.tsx`: renders `LiveContextBar` with sequence/comp name, `tabular-nums` timecode, selection count/labels, empty state (`"No active sequence"`), and invokes `onRefreshContext` & `onQuickAction`.
- `apps/pulse-premiere/cep-plugin/tests/premiere-panel-runtime.test.ts` & `apps/pulse-ae/cep-plugin/tests/panel-runtime.test.ts` (**Review Focus #3**):
  - Polling updates `snapshot.liveContext` without adding any entries to `snapshot.actionLogs`.
  - Overlapping poll ticks are skipped while a previous `get_live_context` call is still pending.
  - Polling pauses when `toggleLock()` locks the panel and clears its interval completely on `stop()` (verified with fake timers — zero calls after `stop()`).
  - `createCheckpoint()` creates a silent `_Pulse_Backups` snapshot on Premiere.

- [ ] **Step 2: Run UI & panel runtime tests to verify RED**

Run: `pnpm --filter @pulse/panel-ui --filter @pulse/premiere-cep-plugin --filter @pulse/ae-cep-plugin test`
Expected: FAIL.

- [ ] **Step 3: Implement `LiveContextBar.tsx`, CSS tokens, `PanelShell`/`PulsePanelApp` props, PR/AE runtime pollers, and `App.tsx` wiring**

- [ ] **Step 4: Build, typecheck, test, and lint UI + both CEP plugins**

Run: `pnpm --filter @pulse/panel-ui build; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/premiere-cep-plugin --filter @pulse/ae-cep-plugin build }; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/panel-ui --filter @pulse/premiere-cep-plugin --filter @pulse/ae-cep-plugin test }; if ($LASTEXITCODE -eq 0) { pnpm lint }`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/panel-ui apps/pulse-premiere/cep-plugin apps/pulse-ae/cep-plugin
git commit -m "feat(panel-ui): add unslopped LiveContextBar, quick actions, and non-blocking PR/AE live context polling"
```

---

### Task 5: macOS Keychain Adapter (`MacOsKeychainSecretStore`), Cross-Platform Factory, macOS CEP Deploy/Doctor & Symlink Containment Hardening

**Files:**

- Create: `packages/security/src/keystore/macos-keychain.ts`
- Create: `packages/security/src/keystore/platform.ts`
- Modify: `packages/security/src/index.ts`
- Modify: `apps/pulse-premiere/mcp-server/src/cli.ts`
- Modify: `apps/pulse-ae/mcp-server/src/cli.ts`
- Modify: `apps/pulse-premiere/cep-plugin/vite.config.ts`
- Modify: `apps/pulse-premiere/cep-plugin/src/App.tsx`
- Modify: `apps/pulse-ae/cep-plugin/vite.config.ts`
- Modify: `apps/pulse-ae/cep-plugin/src/App.tsx`
- Modify: `tools/installer/src/paths.ts`
- Modify: `tools/installer/src/cep-deploy.ts`
- Modify: `tools/installer/src/commands/setup.ts`
- Modify: `tools/installer/src/commands/pair.ts`
- Modify: `tools/installer/src/commands/doctor.ts`
- Create: `apps/pulse-premiere/scripts/dev-deploy-mac.sh`
- Create: `apps/pulse-ae/scripts/dev-deploy-mac.sh`
- Test: `packages/security/tests/macos-keychain.test.ts`
- Test: `tools/installer/tests/macos-and-security.test.ts`

**Interfaces:**

- Consumes: `SecretStore` in `packages/security/src/keystore/types.ts`; `WindowsDpapiSecretStore`; `resolveRealpathOrNearestAncestor` / `isInsideDirectory` in `@pulse/skill-manager`.
- Produces:
  - `MacOsKeychainSecretStore` (`packages/security/src/keystore/macos-keychain.ts`):
    - Implements `SecretStore` using `/usr/bin/security` via `execFile` (`shell: false`, injected `execFileImpl` for cross-OS tests).
    - Service name: `"com.pulse.mcp." + app`, account: `clientId` (validated with `ClientIdSchema`).
    - Maintains a non-secret client-ID index file under `~/Library/Application Support/Pulse/secrets/index.json` (storing ONLY `{ app, clientIds[] }`, zero secret bytes!) so `listAgentIds(app)` is fast and never dumps Keychain entries; reconciles stale index IDs if Keychain returns exit code `44` (`errSecItemNotFound`).
    - **Review Focus #4:** Passes `-w` via `security -i` stdin batch (never putting raw secret hex on process `argv` visible in `ps`!), maps exit code `44` to `null` (get) / `false` (revoke), and scrubs raw hex secrets from any error output.
  - `createPlatformSecretStore(options?: PlatformSecretStoreOptions): SecretStore` (`packages/security/src/keystore/platform.ts`):
    - Returns `WindowsDpapiSecretStore` on `win32`, `MacOsKeychainSecretStore` on `darwin`, and throws `PulseError("ERR_DEPENDENCY_MISSING", ...)` on unsupported platforms unless a custom store is provided.
  - Wires `createPlatformSecretStore()` across both MCP CLIs, both CEP `panel-runtime.cjs` bundles (`App.tsx` + `vite.config.ts`), and `tools/installer` (`pair.ts`, `doctor.ts`).
  - macOS CEP support in `tools/installer`:
    - `enableMacOsCsxsDebugMode({ execFileImpl, dryRun })` runs `defaults write com.adobe.CSXS.11 PlayerDebugMode 1` and `CSXS.12` (`shell: false`).
    - `doctor.ts` checks macOS `/Applications/Adobe Premiere Pro 2025`, `/Applications/Adobe After Effects 2025`, `~/Library/Application Support/Adobe/CEP/extensions`, and `defaults read com.adobe.CSXS.11/12 PlayerDebugMode`.
    - **Review Focus #5a:** `setup.ts` resolves `realpath` of nearest existing ancestor of every project-scope MCP config path and rejects with `ERR_PERMISSION_DENIED` if a symlink escapes `projectDir` (e.g., `<projectDir>/.codex` symlinked outside `projectDir`).
  - Shell deploy scripts `apps/pulse-premiere/scripts/dev-deploy-mac.sh` and `apps/pulse-ae/scripts/dev-deploy-mac.sh` (`set -euo pipefail`, supports `--symlink`, `--enable-debug-mode`, `--skip-build`).

- [ ] **Step 1: Write failing tests in `packages/security/tests/macos-keychain.test.ts` and `tools/installer/tests/macos-and-security.test.ts`**

Cover:

1. **Review Focus #4:** `MacOsKeychainSecretStore` round-trip (`saveAgentSecret`, `getAgentSecret`, `listAgentIds`, `revokeAgentSecret`) via mocked `execFileImpl` verifying secret is passed via stdin (NOT `argv`), exit code `44` returns `null`/`false`, error messages scrub raw hex secrets, and `index.json` stores zero secret bytes.
2. `createPlatformSecretStore` selects DPAPI on `win32`, Keychain on `darwin`, throws `ERR_DEPENDENCY_MISSING` on `linux`.
3. `runSetup` & `runDoctor` with `platform: "darwin"` + fake home/apps/execFile verify macOS CEP path (`~/Library/Application Support/Adobe/CEP/extensions`), `defaults write/read com.adobe.CSXS.11/12`, and `/Applications/Adobe ...` checks.
4. **Review Focus #5a:** `runSetup({ scope: "project" })` rejects when `<projectDir>/.codex` is a symlink/junction pointing outside `projectDir`, leaving the external target completely untouched.

- [ ] **Step 2: Run security & CLI tests to verify RED**

Run: `pnpm --filter @pulse/security --filter @pulse/cli test`
Expected: FAIL.

- [ ] **Step 3: Implement `macos-keychain.ts`, `platform.ts`, cross-app wiring, macOS deploy/doctor, and `setup.ts` symlink guard**

- [ ] **Step 4: Build, typecheck, test, and lint across touched packages**

Run: `pnpm build; if ($LASTEXITCODE -eq 0) { pnpm typecheck }; if ($LASTEXITCODE -eq 0) { pnpm --filter @pulse/security --filter @pulse/cli --filter @pulse/premiere-cep-plugin --filter @pulse/ae-cep-plugin --filter @pulse/premiere-mcp --filter @pulse/ae-mcp test }; if ($LASTEXITCODE -eq 0) { pnpm lint }`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/security apps/pulse-premiere apps/pulse-ae tools/installer
git commit -m "feat(platform): add macOS Keychain secret store, cross-platform CEP/doctor support, and setup symlink guard"
```

---

### Task 6: Security Threat-Model Audit Suite, Community Docs, GitHub Templates, Changesets & v1.0.0 Release Readiness

**Files:**

- Create: `packages/security/tests/threat-model-audit.test.ts`
- Create: `SECURITY.md`
- Create: `CONTRIBUTING.md`
- Create: `CODE_OF_CONDUCT.md`
- Create: `.github/ISSUE_TEMPLATE/bug_report.yml`
- Create: `.github/ISSUE_TEMPLATE/feature_request.yml`
- Create: `.github/PULL_REQUEST_TEMPLATE.md`
- Create: `.changeset/config.json`
- Create: `.changeset/README.md`
- Create: `docs/guides/v1-release-and-security-audit.md`
- Modify: `.github/workflows/ci.yml` (add `macos-latest` to CI matrix alongside `windows-latest` and `ubuntu-latest`)
- Modify: `README.md`
- Modify: `docs/superpowers/plans/2026-12-27-pulse-master-roadmap.md`

**Interfaces:**

- Consumes: All 10 workspace packages (`@pulse/protocol`, `@pulse/security`, `@pulse/media-engine`, `@pulse/panel-ui`, `@pulse/skill-manager`, `@pulse/ae-cep-plugin`, `@pulse/ae-mcp`, `@pulse/premiere-cep-plugin`, `@pulse/premiere-mcp`, `@pulse/cli`).
- Produces:
  - `packages/security/tests/threat-model-audit.test.ts` (**Review Focus #5b**): consolidated threat-model verification suite proving:
    1. Browser CSWSH blocked (`Origin: https://evil.example` → HTTP `403`, zero RPC execution).
    2. Tampered AES-256-GCM ciphertext or HMAC tag rejected.
    3. Replayed nonce & stale timestamp (`> 30s`) rejected by `ReplayGuard`.
    4. Revoked `clientId` immediately rejected without affecting sibling paired clients.
    5. Default security policy blocks `destructive` tier (`ERR_PERMISSION_DENIED`) and Confirm Mode blocks mutate calls on reject/timeout without executing host mutations.
    6. Pairing PIN brute-force / wrong PIN fails cleanly without leaking plaintext secret.
  - `SECURITY.md`: supported versions, local-first threat model table mapping each attack surface to its verified defense + test file, and vulnerability reporting process.
  - `CONTRIBUTING.md` & `CODE_OF_CONDUCT.md` & GitHub issue/PR templates: dev-team setup (`pnpm install`, `pnpm build`, `pnpm test`, `pnpm lint`, `pnpm format:check`), Conventional Commits, ES3 host guidelines, zero-native-addon policy, and license hygiene (MIT/Apache-2.0 only; never commit into global agent dirs or vendor CC-BY-SA into `.agents/skills/`).
  - `.changeset/config.json`: standard Changesets config (`baseBranch: "main"`, `access: "public"`, `fixed` group for `@pulse/*` packages so releases stay lockstepped cleanly).
  - `docs/guides/v1-release-and-security-audit.md`: complete Windows 11 + macOS onboarding guide, live MCP registration guide (`pulse setup --scope user --clients antigravity,claude,codex`), security audit checklist, and v1.0.0 public flip checklist.
  - Updated `README.md` & Master Roadmap marking **M4 Complete — v1.0.0 Ready**.

- [ ] **Step 1: Write `packages/security/tests/threat-model-audit.test.ts` and verify it runs GREEN against `@pulse/security`**

Run: `pnpm --filter @pulse/security test`
Expected: PASS (all existing + new threat-model audit tests pass).

- [ ] **Step 2: Author `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, GitHub templates, `.changeset/config.json`, `docs/guides/v1-release-and-security-audit.md`, update `.github/workflows/ci.yml`, `README.md`, and Master Roadmap**

- [ ] **Step 3: Format docs/JSON/YAML cleanly with Prettier and run FULL 10-package verification**

Run:

```powershell
pnpm exec prettier --write "**/*.{ts,tsx,js,mjs,json,md}"
pnpm build
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
node tools/installer/dist/cli.js doctor --json
```

Expected: All 10 packages pass `build`, `typecheck`, `lint`, `format:check`, and `test` with exit code `0`, and `pulse doctor --json` outputs valid secret-free JSON.

- [ ] **Step 4: Commit**

```bash
git add SECURITY.md CONTRIBUTING.md CODE_OF_CONDUCT.md .github .changeset docs README.md packages/security/tests/threat-model-audit.test.ts
git commit -m "feat(m4): add threat-model audit suite, community docs, Changesets, macOS CI, and v1.0.0 release guide"
```
