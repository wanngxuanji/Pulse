# Pulse M2 — `@pulse/media-engine` & `pulse-premiere` End-to-End Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the deterministic media & license-aware SFX engine (`@pulse/media-engine`), fix the M1 `ae_capture_frame` undo-pollution/alpha bug in `apps/pulse-ae`, and ship the complete **Pulse — Premiere Pro** vertical slice (`apps/pulse-premiere/cep-plugin` + `apps/pulse-premiere/mcp-server`) so AI agents can analyze raw footage (probe, silence/VAD, beats, scenes, loudness, SFX), edit live Premiere Pro 2025 timelines safely with sequence checkpoints, verify frames visually, and stream every action into the shared unslopped `@pulse/panel-ui` panel.

**Architecture:** Extend `@pulse/protocol` with canonical cross-app media/SFX schemas (dual rational-frame + seconds coordinates) and 16 Premiere Pro RPC schemas. Build `@pulse/media-engine` in pure TypeScript around a hardened Windows-first `FfmpegRunner`, stat-keyed probe cache, 8 kHz PCM DSP (`Float32Array`), license-aware local/CC0/Freesound SFX resolver, atomic stage-verify-publish file guard, and an optional lazy Python/`faster-whisper` transcription sidecar. Build `apps/pulse-premiere/cep-plugin` as a dedicated CEP 12 extension (`127.0.0.1:19421`) reusing 100% of `@pulse/panel-ui` and `@pulse/security`, backed by an ES3-audited Premiere ExtendScript/QE host (`$.evalFile` cached) and `PremiereCepHostAdapter`, and expose the 16 Premiere tools + 7 Media/SFX tools via `@pulse/premiere-mcp` over `stdio`.

**Tech Stack:** TypeScript 5.9 (`strict: true`), Node.js >=20, `pnpm` workspaces, Turborepo, React 19, Vite (Chrome 99 IIFE), `esbuild`, `@modelcontextprotocol/sdk`, Zod, Vitest, FFmpeg / `ffprobe` CLI (optional Python `faster-whisper` sidecar), Adobe CEP 12 / ExtendScript ES3 + QE DOM (Premiere Pro 2025).

**Spec & Reference Inputs:**

- Architecture Spec: [2026-12-27-pulse-architecture-design.md](file:///d:/Code%20Project/Pulse/docs/superpowers/specs/2026-12-27-pulse-architecture-design.md)
- Reference Research Notes: [reference-architecture-notes.md](file:///d:/Code%20Project/Pulse/docs/reference-architecture-notes.md)

## Global Constraints

- Target v1 platform is Windows 11 + Adobe Premiere Pro 2025 (v25.x) & After Effects 2025 (v25.x), keeping OS path/keystore/process abstractions cross-platform ready for macOS.
- Node.js >=20 baseline; **zero native C++ (`node-gyp`) dependencies** in core packages, `@pulse/media-engine`, or CEP bundles (PNG alpha compositing/downscaling uses pure JS or FFmpeg CLI, never native `sharp`/`canvas`).
- All loopback sockets bind strictly to `127.0.0.1` (default Premiere port `19421`, AE port `19422`), enforce encrypted AES-256-GCM + HMAC-SHA256 envelopes, reject browser `Origin` headers, and persist per-agent secrets via `WindowsDpapiSecretStore`.
- Every Premiere ExtendScript bundle (`dist/cep/host/pulse-premiere-host.jsx`) MUST be strict ES3 (zero `const`, `let`, `=>`, `class`, template literals, or native `JSON`), escape `U+2028`/`U+2029`, reject NUL (`\u0000`) inputs, and load once via `$.evalFile()` with hash guard.
- Premiere Pro has no `beginUndoGroup()`: every risky/multi-step timeline edit relies on `premiere.checkpoint_sequence` (`seq.clone()` + `sequenceID` diff) and guarded `qe.project.undo()`, and every mutating host call MUST verify state via readback.
- All `ffmpeg`/`ffprobe` spawns go exclusively through `FfmpegRunner` using argument arrays (`shell: false`), `-nostdin`, `-protocol_whitelist file,pipe`, Windows unquoted filtergraph paths (`C\\:/...`), bounded stdout/stderr byte caps, and orphan-proof process-tree termination.
- Every workspace package must maintain `tsconfig.test.json` wired to `"typecheck": "tsc -p tsconfig.test.json --noEmit"`, while `"build"` emits only `src/` into `dist/`.
- Never write to global agent directories (`~/.claude`, `~/.gemini`, `~/.codex`, `~/.agents`) or modify `.agents/skills/` / `docs/reference-skills/`.
- All MCP `stdio` server logs go exclusively to `stderr` (never `stdout`).

## Review Focus

- **Premiere CEP `evalScript` permanent wedge on JS timeout:** If a JS timeout rejects while a native PlugPlug `evalScript` callback is still running and the adapter immediately dispatches a second `evalScript`, CEP wedges permanently until Premiere restarts → pinned by a serialized lock test proving a timed-out call keeps the host marked wedged/busy (rejecting subsequent calls cleanly with `ERR_HOST_EXECUTION` until callback settles) and defers Node I/O via `setTimeout(..., 0)` (Task 5).
- **QE track clip index mismatch & `exportFramePNG` dot-truncation + straight RGBA alpha:** Indexing `qeTrack.getItemAt(domIndex)` hits gaps/transitions instead of clips, passing dots in `exportFramePNG` paths truncates filenames silently, and raw QE PNGs store faded pixels in straight alpha → pinned by unit tests asserting `start.ticks` clip matching, dot-free temp stem enforcement, and pure-JS RGBA-over-black compositing on captured PNGs (Task 5).
- **Windows FFmpeg filtergraph injection, drive-letter corruption, and orphan `ffmpeg.exe` leaks:** Unsanitized `NaN`/`Infinity` values, misquoted `C:\...` filtergraph paths, missing `-protocol_whitelist`, or unkilled child trees on timeout break Windows users → pinned by `FfmpegRunner` unit tests covering Windows filter path escaping, protocol lockdown flags, byte-cap aborts, and tree-kill invocation on timeout (Task 2).
- **SFX license violation or self-overwriting source footage:** Downloading non-allowlisted SFX licenses or letting an output path resolve onto an immutable input footage file causes legal/data-loss bugs → pinned by license-allowlist enforcement tests and immutable-input/symlink rejection tests in `SfxCatalog` & `stageAndPublishFile` (Task 3).
- **`ae_capture_frame` polluting After Effects undo stack or washing out transparent dark comps:** Lowering `comp.resolutionFactor` injects 2 stray undo steps outside `beginUndoGroup`, and `saveFrameToPng` emits `alpha = 0` on comp background pixels → pinned by AE host + adapter tests asserting `comp.resolutionFactor` is never lowered and captured PNG alpha channels are forced opaque `255` (Task 4).

---

## File Map (M2)

```text
Pulse/
├── packages/
│   ├── protocol/
│   │   ├── src/
│   │   │   ├── errors.ts                                  # Add ERR_DEPENDENCY_MISSING
│   │   │   ├── media.ts                                   # Media probe, silence, beat, scene, loudness, transcript, SFX, plan validation schemas
│   │   │   ├── premiere.ts                                # PREMIERE_METHODS (16) + param/result Zod schemas
│   │   │   └── index.ts                                   # Re-export media & premiere schemas
│   │   └── tests/
│   │       ├── media-protocol.test.ts
│   │       └── premiere-protocol.test.ts
│   └── media-engine/
│       ├── package.json                                   # @pulse/media-engine
│       ├── tsconfig.json
│       ├── tsconfig.test.json
│       ├── vitest.config.ts
│       ├── src/
│       │   ├── index.ts                                   # Public exports
│       │   ├── ffmpeg-runner.ts                           # Hardened spawn, Windows filter path escaping, byte caps, tree-kill, dependency probe
│       │   ├── probe.ts                                   # ffprobe wrapper + stat/64KB-SHA256 cache + safe rational FPS parser
│       │   ├── analysis.ts                                # 8kHz PCM Float32Array silence/RMS/waveform, rational beat grid, scene cuts, loudnorm/blackdetect
│       │   ├── plan-validator.ts                          # Pre-execution edit plan dry-run validator
│       │   ├── whisper-sidecar.ts                         # Optional lazy Python faster-whisper JSON-over-stdio sidecar with graceful degradation
│       │   ├── sfx.ts                                     # License-aware SFX catalog (local index, CC0 manifest, optional Freesound API)
│       │   ├── atomic-publish.ts                          # Immutable input guard + hidden temp staging + optional verify + atomic rename
│       │   └── png-utils.ts                               # Pure-JS PNG RGBA-over-black / opaque alpha=255 compositor (zero native deps)
│       └── tests/
│           ├── ffmpeg-runner.test.ts
│           ├── analysis.test.ts
│           ├── whisper-sidecar.test.ts
│           ├── sfx-and-publish.test.ts
│           └── png-utils.test.ts
└── apps/
    ├── pulse-ae/
    │   └── cep-plugin/
    │       ├── host/src/vision.ts                         # Stop lowering comp.resolutionFactor (undo-safe capture)
    │       ├── src/ae-host-adapter.ts                     # Force opaque alpha=255 on captured PNG bytes
    │       └── tests/host-es3.test.ts                     # Pin undo-safe capture + opaque alpha
    └── pulse-premiere/
        ├── cep-plugin/
        │   ├── package.json                               # @pulse/premiere-cep-plugin
        │   ├── tsconfig.json
        │   ├── tsconfig.lib.json
        │   ├── tsconfig.test.json
        │   ├── vite.config.ts                             # Chrome 99 IIFE CEP 12 build + manifest + panel-runtime.cjs
        │   ├── CSXS/manifest.xml                          # CEP 12 manifest (PPRO 24.0+, com.pulse.premiere)
        │   ├── host/
        │   │   ├── tsconfig.json
        │   │   ├── build-host.mjs                         # Compiles host/src/entry.ts -> dist/cep/host/pulse-premiere-host.jsx (ES3)
        │   │   └── src/
        │   │       ├── json-es3.ts                        # ES3 JSON stringify/parse (escapes U+2028/U+2029, try/catch getters)
        │   │       ├── ticks.ts                           # 254016000000 ticks/sec, NTSC exact rates, HH:MM:SS:FF timecode, __writeClipSpan
        │   │       ├── introspect.ts                      # health_check, get_project_state, get_timeline_state
        │   │       ├── checkpoint.ts                      # checkpoint_sequence (seq.clone + sequenceID diff + guarded qe.project.undo)
        │   │       ├── timeline.ts                        # import_media, create_sequence, manage_tracks, place_clips, edit_clips, razor_timeline, set_clip_motion
        │   │       ├── effects.ts                         # apply_effect_or_transition (direct by-name probe + DOM readback), manage_markers, create_caption_track
        │   │       ├── vision.ts                          # capture_frame (dot-free stem + HH:MM:SS:FF), export_sequence (AME/.epr preflight)
        │   │       └── entry.ts                           # __pulsePremiereDispatch(jsonPayload) + __PULSE_PREMIERE_HOST_HASH
        │   ├── src/
        │   │   ├── index.html                             # Graphite #0f0f10 canvas
        │   │   ├── main.tsx
        │   │   ├── App.tsx                                # Wires @pulse/panel-ui (app="premiere") <-> PremierePanelRuntime
        │   │   ├── index.ts
        │   │   ├── premiere-host-adapter.ts               # HostAdapter: $.evalFile bootstrap, non-wedging evalScript lock, RGBA-over-black frame composite
        │   │   └── panel-runtime.ts                       # PulsePanelServer (127.0.0.1:19421), DPAPI store, approval queue, action log
        │   └── tests/
        │       ├── premiere-host-es3.test.ts              # ES3 syntax audit, QE clip matching, tick/span math, modal blockers, non-wedging lock, alpha composite
        │       └── premiere-panel-runtime.test.ts         # Runtime pairing, approval gate, action log, server lifecycle
        ├── mcp-server/
        │   ├── package.json                               # @pulse/premiere-mcp (bin: pulse-premiere-mcp)
        │   ├── tsconfig.json
        │   ├── tsconfig.test.json
        │   ├── src/
        │   │   ├── index.ts                               # createPremiereMcpServer + createPremiereAgentInvoker
        │   │   ├── tools.ts                               # 16 Premiere tools + 6 Media/SFX Engine tools (22 total)
        │   │   └── cli.ts                                 # stdio runner (--client-id, stderr-only, Windows stdin EOF shutdown)
        │   └── tests/
        │       ├── premiere-mcp-tools.test.ts             # Schema validation, error hints, multimodal PNG block, no-stdout check
        │       └── m2-e2e-contract.test.ts                # Full MCP Client <-> @pulse/premiere-mcp <-> AES/HMAC WS <-> PremierePanelRuntime <-> MockHost + MediaEngine
        └── scripts/
            └── dev-deploy-win.ps1                         # Dev copy to %APPDATA%\Adobe\CEP\extensions\com.pulse.premiere + CSXS.11/12 PlayerDebugMode
└── docs/guides/
    └── premiere-2025-smoke-checklist.md                   # Live Windows 11 + Premiere Pro 2025 verification guide
```

---

### Task 1: `@pulse/protocol` — Premiere Pro (16 Methods) & Media/SFX Domain Schemas

**Files:**

- Modify: `packages/protocol/src/errors.ts`
- Create: `packages/protocol/src/media.ts`
- Create: `packages/protocol/src/premiere.ts`
- Modify: `packages/protocol/src/index.ts`
- Test: `packages/protocol/tests/media-protocol.test.ts`
- Test: `packages/protocol/tests/premiere-protocol.test.ts`

**Interfaces:**

- Consumes: `PulseErrorCodeSchema`, `PulseError`, `HostCapabilitiesSchema`, `PermissionTier` from `@pulse/protocol`.
- Produces:
  - `PULSE_ERROR_CODES` including `"ERR_DEPENDENCY_MISSING"`.
  - `media.ts`: `RationalTimeSchema`, `MediaProvenanceSchema`, `MediaProbeResultSchema`, `SilenceRegionSchema`, `KeepSegmentSchema`, `SilenceAnalysisSchema`, `BeatEventSchema`, `BeatGridAnalysisSchema`, `SceneCutSchema`, `ShotIntervalSchema`, `SceneAnalysisSchema`, `LoudnessReportSchema`, `TranscriptWordSchema`, `TranscriptSegmentSchema`, `TranscriptResultSchema`, `SfxLicenseSchema`, `SfxItemSchema`, `SfxSearchParamsSchema`, `SfxSearchResultSchema`, `EditPlanStepSchema`, `PlanValidationReceiptSchema` (plus inferred TS types).
  - `premiere.ts`: `PREMIERE_METHODS` (`16` dot-delimited RPC method names: `premiere.health_check`, `premiere.get_project_state`, `premiere.get_timeline_state`, `premiere.checkpoint_sequence`, `premiere.import_media`, `premiere.create_sequence`, `premiere.manage_tracks`, `premiere.place_clips`, `premiere.edit_clips`, `premiere.razor_timeline`, `premiere.set_clip_motion`, `premiere.apply_effect_or_transition`, `premiere.manage_markers`, `premiere.create_caption_track`, `premiere.capture_frame`, `premiere.export_sequence`) and strict Zod param/result schemas for all 16 methods.

- [ ] **Step 1: Write failing protocol tests (`media-protocol.test.ts` & `premiere-protocol.test.ts`)**

  Assert:
  - `PulseErrorCodeSchema.parse("ERR_DEPENDENCY_MISSING")` succeeds.
  - `MediaProbeResultSchema` accepts valid probe payloads with `provenance.fingerprintSha256_64k` and rejects non-finite `fps`/`durationSec` or negative dimensions.
  - `SilenceAnalysisSchema` enforces `endSec > startSec` on every region and `keepSegments` frame consistency.
  - `BeatGridAnalysisSchema`, `SceneAnalysisSchema`, `LoudnessReportSchema`, `TranscriptResultSchema` enforce strict finite fields (`strict()`).
  - `SfxSearchParamsSchema` defaults `allowedLicenses` to `["CC0", "CC-BY"]` and rejects unknown license values.
  - `PREMIERE_METHODS` contains exactly the 16 canonical methods; `PremierePlaceClipsParamsSchema` enforces non-empty batch (`1..100` items) and optional `linkAudio` (default `true`); `PremiereCheckpointSequenceParamsSchema` supports `action: "create" | "undo"` requiring `expectedUndoStackIndex` when `action === "undo"`; `PremiereImportMediaParamsSchema` rejects `.ass` and `.ssa` extensions at schema validation time with a clear message; `PremiereCaptureFrameResultSchema` matches `image/png` + `base64` + `width` + `height` + `timecode`.

- [ ] **Step 2: Run tests to verify they fail**

  Run: `pnpm --filter @pulse/protocol test`
  Expected: FAIL (`media.js` / `premiere.js` not found, `ERR_DEPENDENCY_MISSING` rejected).

- [ ] **Step 3: Implement `errors.ts` update, `media.ts`, `premiere.ts`, and barrel exports in `index.ts`**

  - Add `"ERR_DEPENDENCY_MISSING"` to `PULSE_ERROR_CODES` in `packages/protocol/src/errors.ts`.
  - Implement all strict Zod schemas and exported types in `packages/protocol/src/media.ts` and `packages/protocol/src/premiere.ts`.
  - Re-export all new schemas and types from `packages/protocol/src/index.ts`.

- [ ] **Step 4: Build, typecheck, and run `@pulse/protocol` tests**

  Run: `pnpm --filter @pulse/protocol build; pnpm --filter @pulse/protocol typecheck; pnpm --filter @pulse/protocol test`
  Expected: PASS (all existing 21 tests + new media & premiere protocol tests).

- [ ] **Step 5: Commit**

  ```bash
  git add packages/protocol
  git commit -m "feat(protocol): add media engine and Premiere Pro domain schemas"
  ```

---

### Task 2: `@pulse/media-engine` — Hardened `FfmpegRunner`, Stat-Keyed Probe, DSP Analysis, Plan Validator & Optional Whisper Sidecar

**Files:**

- Create: `packages/media-engine/package.json`
- Create: `packages/media-engine/tsconfig.json`
- Create: `packages/media-engine/tsconfig.test.json`
- Create: `packages/media-engine/vitest.config.ts`
- Create: `packages/media-engine/src/ffmpeg-runner.ts`
- Create: `packages/media-engine/src/probe.ts`
- Create: `packages/media-engine/src/analysis.ts`
- Create: `packages/media-engine/src/plan-validator.ts`
- Create: `packages/media-engine/src/whisper-sidecar.ts`
- Create: `packages/media-engine/src/png-utils.ts`
- Create: `packages/media-engine/src/index.ts`
- Test: `packages/media-engine/tests/ffmpeg-runner.test.ts`
- Test: `packages/media-engine/tests/analysis.test.ts`
- Test: `packages/media-engine/tests/whisper-sidecar.test.ts`
- Test: `packages/media-engine/tests/png-utils.test.ts`

**Interfaces:**

- Consumes: `@pulse/protocol` (`PulseError`, `MediaProbeResult`, `SilenceAnalysis`, `BeatGridAnalysis`, `SceneAnalysis`, `LoudnessReport`, `TranscriptResult`, `PlanValidationReceipt`).
- Produces:
  - `escapeFfmpegFilterPath(filePath: string, platform?: NodeJS.Platform): string`
  - `sanitizeFfmpegNumber(value: number, label: string): string`
  - `FfmpegRunner` (`runFfmpeg(args, opts)`, `runFfprobe(args, opts)`, `checkAvailability()`) with injectable `spawnImpl` for deterministic CI tests (no real `ffmpeg` required in unit tests!).
  - `MediaProber` (`probe(filePath): Promise<MediaProbeResult>`, `computePartialSha256(filePath): Promise<string>`).
  - `detectSilencesFromPcm(samples: Float32Array, sampleRate: number, opts)` + `detectSilences(runner, prober, filePath, opts): Promise<SilenceAnalysis>`.
  - `detectBeatsFromPcm(samples: Float32Array, sampleRate: number, fps: number, opts)` + `detectBeats(runner, prober, filePath, opts): Promise<BeatGridAnalysis>`.
  - `detectScenes(runner, prober, filePath, opts): Promise<SceneAnalysis>`.
  - `analyzeLoudness(runner, prober, filePath, opts): Promise<LoudnessReport>` (parses `loudnorm=print_format=json` + `blackdetect` lead check).
  - `validateEditPlan(plan, mediaDurationSec, fps): PlanValidationReceipt`.
  - `transcribeAudio(filePath, opts): Promise<TranscriptResult>` (optional lazy Python `faster-whisper` stdio runner returning typed `PulseError("ERR_DEPENDENCY_MISSING")` when Python or `faster_whisper` is unavailable).
  - `compositePngOverBackground(pngBytes: Buffer, bgRgb?: [number, number, number]): Buffer` (pure JS inflate/deflate via `node:zlib` + PNG chunk parser/CRC32, supports 8-bit RGBA PNG type 6: blends straight alpha over `bgRgb` default `[0,0,0]` and writes opaque `alpha = 255` — used by BOTH AE opaque fix and Premiere QE straight-alpha fix!).

- [ ] **Step 1: Write failing tests for `FfmpegRunner`, `analysis`, `whisper-sidecar`, and `png-utils`**

  Pin every Review Focus & guardrail:
  - `ffmpeg-runner.test.ts`:
    - `escapeFfmpegFilterPath("C:\\Users\\demo\\sub:1.ass", "win32")` → unquoted `C\\:/Users/demo/sub\\:1.ass` (preserves drive letter, double-escapes colon, forward slashes); POSIX path returns single-quoted escaped string.
    - `sanitizeFfmpegNumber(NaN, "t")` / `Infinity` throws `PulseError("ERR_INVALID_PARAMS")`.
    - `runFfmpeg` always prepends `-nostdin` and `-protocol_whitelist`, `file,pipe`, uses `shell: false`, rejects `ENOENT` with `PulseError("ERR_DEPENDENCY_MISSING")`.
    - Exceeding `maxStdoutBytes` or `timeoutMs` aborts, invokes process-tree kill hook (`taskkill /T /F` on `win32`), and throws `PulseError("ERR_TIMEOUT" | "ERR_HOST_EXECUTION")`.
  - `analysis.test.ts`:
    - `MediaProber.probe()` parses rational `"30000/1001"`, ignores `"0/1"` cover-art streams, caches by `(realpath, size, mtimeMs)`, invalidates on file change, and computes 64 KB partial SHA-256.
    - `detectSilencesFromPcm()` detects a synthetic 1.0s silent gap inside a 3.0s 440Hz sine `Float32Array` and emits exact clamped `keepSegments[]` with `keepMarginSec`.
    - `detectBeatsFromPcm()` detects synthetic 120 BPM impulses (0.5s apart) at 30fps and outputs frame-snapped `beats[]` with exact integer `frame` and `residualMs`.
    - `detectScenes()` parses `lavfi.scene_score` lines from mocked FFmpeg output into `cuts[]` and `shots[]`.
    - `analyzeLoudness()` parses `loudnorm` JSON block from stderr (`input_i`, `input_tp`, `input_lra`), flags clipping (`input_tp > -1`), and fails closed on `-inf` silence.
    - `validateEditPlan()` rejects overlapping/out-of-bounds/negative ranges with structured `{ valid: false, errors }`.
  - `whisper-sidecar.test.ts`:
    - Returns typed `PulseError("ERR_DEPENDENCY_MISSING")` when Python binary is missing or exits with `ModuleNotFoundError: faster_whisper`.
    - Parses valid monotonic JSON transcript output from mocked sidecar into `TranscriptResultSchema`.
  - `png-utils.test.ts`:
    - Builds a real 2×2 RGBA PNG with a semi-transparent white pixel (`[255, 255, 255, 128]`) and transparent background (`[0, 0, 0, 0]`), runs `compositePngOverBackground(png, [0, 0, 0])`, and verifies valid PNG signature + `IEND` trailer + pixel RGB composited to `[128, 128, 128, 255]` and `[0, 0, 0, 255]`.

- [ ] **Step 2: Run tests to verify they fail**

  Run: `pnpm install; pnpm --filter @pulse/media-engine test`
  Expected: FAIL (source modules not implemented yet).

- [ ] **Step 3: Implement `packages/media-engine` core modules**

  Implement `package.json`, tsconfigs, `ffmpeg-runner.ts`, `probe.ts`, `analysis.ts`, `plan-validator.ts`, `whisper-sidecar.ts`, `png-utils.ts`, and `index.ts` strictly matching all interfaces and global constraints (pure Node/TS, `node:zlib` + `node:crypto`, zero native addons).

- [ ] **Step 4: Build, typecheck, and run `@pulse/media-engine` tests**

  Run: `pnpm --filter @pulse/media-engine build; pnpm --filter @pulse/media-engine typecheck; pnpm --filter @pulse/media-engine test`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add packages/media-engine pnpm-lock.yaml
  git commit -m "feat(media-engine): add hardened FfmpegRunner, probe cache, DSP analysis, Whisper sidecar, and pure-JS PNG compositor"
  ```

---

### Task 3: `@pulse/media-engine` — License-Aware SFX Engine & Atomic Stage-Verify-Publish

**Files:**

- Create: `packages/media-engine/src/sfx.ts`
- Create: `packages/media-engine/src/atomic-publish.ts`
- Modify: `packages/media-engine/src/index.ts`
- Test: `packages/media-engine/tests/sfx-and-publish.test.ts`

**Interfaces:**

- Consumes: `SfxSearchParams`, `SfxSearchResult`, `SfxItem`, `SfxLicense`, `PulseError` from `@pulse/protocol`; `computePartialSha256` from `./probe.js`.
- Produces:
  - `SfxCatalog` (`search(params: SfxSearchParams): Promise<SfxSearchResult>`, `download(item: SfxItem, targetDir: string): Promise<{ localPath: string; attributionPath?: string }>`) supporting:
    1. Local indexed audio directories (`.wav`, `.mp3`, `.flac`, `.ogg`, `.aiff`) tagged `"LOCAL"` with 64 KB SHA-256 dedup.
    2. Bundled/local CC0 manifest JSON provider (e.g., EditAtlas/CC0 catalog) with optional SHA-256 integrity check on download.
    3. Optional Freesound REST provider (injectable `fetchImpl`, API key passed via options — never logged) strictly filtering results against `params.allowedLicenses` (default `["CC0", "CC-BY"]`) and writing a sibling `.attribution.json` for `CC-BY` assets.
  - `stageAndPublishFile(opts: { destinationPath: string; immutableInputPaths?: string[]; overwrite?: boolean; writeTemp: (tempPath: string) => Promise<void>; verifyTemp?: (tempPath: string) => Promise<void> }): Promise<{ publishedPath: string }>`.

- [ ] **Step 1: Write failing tests in `packages/media-engine/tests/sfx-and-publish.test.ts`**

  Assert:
  - `SfxCatalog.search()` merges local audio files + manifest entries + mocked Freesound results, filters out non-allowlisted licenses (e.g., `"CC-BY-NC"` or `"ALL-RIGHTS-RESERVED"` rejected when `allowedLicenses: ["CC0", "CC-BY"]`), and deduplicates identical content hashes.
  - `SfxCatalog.download()` verifies SHA-256 when provided (rejecting mismatched hash cleanly without leaving partial files) and writes `.attribution.json` for `CC-BY` downloads.
  - `stageAndPublishFile()` rejects overwriting any path in `immutableInputPaths` (even via relative path normalization), rejects existing destination when `overwrite: false`, cleans up the hidden `.pulse_tmp_*` file when `verifyTemp` throws, and atomically publishes on success.

- [ ] **Step 2: Run test to verify it fails**

  Run: `pnpm --filter @pulse/media-engine test`
  Expected: FAIL (`sfx.ts` / `atomic-publish.ts` missing).

- [ ] **Step 3: Implement `sfx.ts`, `atomic-publish.ts`, and re-export in `index.ts`**

- [ ] **Step 4: Build, typecheck, and run `@pulse/media-engine` tests**

  Run: `pnpm --filter @pulse/media-engine build; pnpm --filter @pulse/media-engine typecheck; pnpm --filter @pulse/media-engine test`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add packages/media-engine
  git commit -m "feat(media-engine): add license-aware SFX catalog and atomic stage-verify-publish"
  ```

---

### Task 4: `apps/pulse-ae` Polish Fix — Undo-Safe & Opaque `ae_capture_frame`

**Files:**

- Modify: `apps/pulse-ae/cep-plugin/package.json` (depend on `@pulse/media-engine` workspace)
- Modify: `apps/pulse-ae/cep-plugin/host/src/vision.ts`
- Modify: `apps/pulse-ae/cep-plugin/src/ae-host-adapter.ts`
- Modify: `apps/pulse-ae/cep-plugin/tests/host-es3.test.ts`

**Interfaces:**

- Consumes: `compositePngOverBackground` from `@pulse/media-engine`.
- Produces: Same `ae.capture_frame` protocol contract, now without lowering `comp.resolutionFactor` (eliminating 2 stray AE undo entries outside `beginUndoGroup`) and with opaque `alpha = 255` dark-background PNG output.

- [ ] **Step 1: Write failing tests in `apps/pulse-ae/cep-plugin/tests/host-es3.test.ts`**

  Assert:
  - Compiled `dist/cep/host/pulse-ae-host.jsx` does NOT assign `comp.resolutionFactor =` inside `handleCaptureFrame` (preventing AE undo-stack pollution).
  - `AeCepHostAdapter` passes captured RGBA PNGs with transparent background (`alpha = 0`) through `compositePngOverBackground`, returning a valid PNG whose pixels are opaque (`alpha = 255`) while preserving `width`, `height`, and temp-file unlink cleanup.

- [ ] **Step 2: Run test to verify it fails**

  Run: `pnpm --filter @pulse/ae-cep-plugin build; pnpm --filter @pulse/ae-cep-plugin test`
  Expected: FAIL (`comp.resolutionFactor` still mutated; alpha still 0).

- [ ] **Step 3: Update `vision.ts` and `ae-host-adapter.ts`**

  - In `host/src/vision.ts`, remove `comp.resolutionFactor = factor` / `finally` mutation and return actual captured `comp.width / comp.resolutionFactor[0]` & `comp.height / comp.resolutionFactor[1]`.
  - In `src/ae-host-adapter.ts`, run `compositePngOverBackground(pngBytes, [0, 0, 0])` on valid RGBA PNGs before base64 encoding.

- [ ] **Step 4: Rebuild, typecheck, and run AE plugin + MCP tests**

  Run: `pnpm --filter @pulse/ae-cep-plugin build; pnpm --filter @pulse/ae-cep-plugin typecheck; pnpm --filter @pulse/ae-cep-plugin test; pnpm --filter @pulse/ae-mcp test`
  Expected: PASS (all existing + new undo-safe & alpha tests).

- [ ] **Step 5: Commit**

  ```bash
  git add apps/pulse-ae/cep-plugin pnpm-lock.yaml
  git commit -m "fix(pulse-ae): avoid resolutionFactor undo pollution and composite opaque alpha on capture_frame"
  ```

---

### Task 5: `apps/pulse-premiere/cep-plugin` — ES3 ExtendScript Host & `PremiereCepHostAdapter`

**Files:**

- Create: `apps/pulse-premiere/cep-plugin/package.json`
- Create: `apps/pulse-premiere/cep-plugin/tsconfig.json`
- Create: `apps/pulse-premiere/cep-plugin/tsconfig.lib.json`
- Create: `apps/pulse-premiere/cep-plugin/tsconfig.test.json`
- Create: `apps/pulse-premiere/cep-plugin/host/tsconfig.json`
- Create: `apps/pulse-premiere/cep-plugin/host/build-host.mjs`
- Create: `apps/pulse-premiere/cep-plugin/host/src/json-es3.ts`
- Create: `apps/pulse-premiere/cep-plugin/host/src/ticks.ts`
- Create: `apps/pulse-premiere/cep-plugin/host/src/introspect.ts`
- Create: `apps/pulse-premiere/cep-plugin/host/src/checkpoint.ts`
- Create: `apps/pulse-premiere/cep-plugin/host/src/timeline.ts`
- Create: `apps/pulse-premiere/cep-plugin/host/src/effects.ts`
- Create: `apps/pulse-premiere/cep-plugin/host/src/vision.ts`
- Create: `apps/pulse-premiere/cep-plugin/host/src/entry.ts`
- Create: `apps/pulse-premiere/cep-plugin/src/premiere-host-adapter.ts`
- Test: `apps/pulse-premiere/cep-plugin/tests/premiere-host-es3.test.ts`

**Interfaces:**

- Consumes: `PREMIERE_METHODS`, all 16 Premiere Zod schemas, `HostAdapter`, `HostCapabilities`, `PulseError` from `@pulse/protocol`; `compositePngOverBackground` from `@pulse/media-engine`.
- Produces:
  - Built ES3 host artifact `apps/pulse-premiere/cep-plugin/dist/cep/host/pulse-premiere-host.jsx` exposing global `__pulsePremiereDispatch(jsonPayload)` and `__PULSE_PREMIERE_HOST_HASH`.
  - `PremiereCepHostAdapter` implementing `HostAdapter` with:
    - Authoritative `resolveMethodTier(method)` (`read` for health/project/timeline/capture; `mutate` for checkpoint/import/create_sequence/manage_tracks(add/mute)/place/edit/razor/motion/effect/marker/caption/export; `destructive` for `manage_tracks(delete)` or `edit_clips(remove)` or `checkpoint_sequence(undo)`).
    - Version-hashed `$.evalFile("<hostPath>")` bootstrap (never inlines the full host bundle on every call).
    - Non-wedging `evalScriptBusy` guard: if an `evalScript` times out, the adapter marks the host bridge busy/wedged and rejects subsequent calls with `ERR_HOST_EXECUTION` until the native callback settles (never firing concurrent `evalScript` calls); defers continuation via `setTimeout(..., 0)`.
    - Dot-free temp stem generation for `premiere.capture_frame` (`pulseframe_<uuidNoDashes>`), PNG flush polling, `compositePngOverBackground(bytes, [0, 0, 0])`, and guaranteed temp unlink.

- [ ] **Step 1: Write failing tests in `apps/pulse-premiere/cep-plugin/tests/premiere-host-es3.test.ts`**

  Pin all critical Premiere invariants:
  - Static ES3 audit on compiled `dist/cep/host/pulse-premiere-host.jsx`: zero `const`, `let`, `=>`, `class`, template literals, or bare `JSON.stringify`/`JSON.parse`; includes `U+2028`/`U+2029` escaping; includes `254016000000` tick math, `start.ticks` QE clip matching (no `getItemAt(domIndex)`), `seq.clone()` `sequenceID` diff checkpointing, direct `getVideoEffectByName` probe, and dot-free `exportFramePNG` timecode formatting.
  - `PremiereCepHostAdapter` unit tests (mock `evalScript`):
    - Rejects NUL (`\u0000`) in any string parameter before calling `evalScript`.
    - Loads host via `$.evalFile(...)` check rather than inlining host code.
    - Non-wedging lock: when call 1 times out while `evalScript` Promise is still unresolved, call 2 immediately rejects with `ERR_HOST_EXECUTION` (busy/wedged) and `evalScript` is NOT called a second time until call 1 settles.
    - `premiere.capture_frame` passes a dot-free `outputStem` (zero `.` characters in basename), waits for `<outputStem>.png`, composites straight RGBA alpha over black (`alpha = 255`), returns valid `base64`, and unlinks the temp file in `finally`.
    - `premiere.import_media` rejects `.ass`/`.ssa` paths with `ERR_INVALID_PARAMS` before calling `evalScript`.
    - `premiere.export_sequence` rejects non-`.epr` or relative preset paths with `ERR_INVALID_PARAMS`.
    - Maps `"EvalScript error."` and malformed JSON to `PulseError("ERR_HOST_EXECUTION")`.

- [ ] **Step 2: Run tests to verify they fail**

  Run: `pnpm install; pnpm --filter @pulse/premiere-cep-plugin test`
  Expected: FAIL.

- [ ] **Step 3: Implement ES3 Premiere host modules, `build-host.mjs`, and `PremiereCepHostAdapter`**

  Build `json-es3.ts`, `ticks.ts`, `introspect.ts`, `checkpoint.ts`, `timeline.ts`, `effects.ts`, `vision.ts`, `entry.ts`, `build-host.mjs` (same `esbuild` ES5/ES3 downlevel + verification pipeline as `apps/pulse-ae`), and `premiere-host-adapter.ts`.

- [ ] **Step 4: Build host, typecheck, and run tests**

  Run: `pnpm --filter @pulse/premiere-cep-plugin build:host; pnpm --filter @pulse/premiere-cep-plugin typecheck; pnpm --filter @pulse/premiere-cep-plugin test`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add apps/pulse-premiere/cep-plugin pnpm-lock.yaml
  git commit -m "feat(pulse-premiere): implement ES3 Premiere host bridge and PremiereCepHostAdapter"
  ```

---

### Task 6: `apps/pulse-premiere/cep-plugin` — CEP 12 Manifest, Runtime (`127.0.0.1:19421`), Shared Panel UI & Windows Deploy Kit

**Files:**

- Create: `apps/pulse-premiere/cep-plugin/CSXS/manifest.xml`
- Create: `apps/pulse-premiere/cep-plugin/vite.config.ts`
- Create: `apps/pulse-premiere/cep-plugin/src/index.html`
- Create: `apps/pulse-premiere/cep-plugin/src/main.tsx`
- Create: `apps/pulse-premiere/cep-plugin/src/panel-runtime.ts`
- Create: `apps/pulse-premiere/cep-plugin/src/App.tsx`
- Create: `apps/pulse-premiere/cep-plugin/src/index.ts`
- Create: `apps/pulse-premiere/scripts/dev-deploy-win.ps1`
- Create: `docs/guides/premiere-2025-smoke-checklist.md`
- Test: `apps/pulse-premiere/cep-plugin/tests/premiere-panel-runtime.test.ts`

**Interfaces:**

- Consumes: `PulsePanelApp` (`app="premiere"`) & `@pulse/panel-ui/styles.css` from `@pulse/panel-ui`; `PulsePanelServer`, `DEFAULT_PORTS` (`premiere: 19421`), `WindowsDpapiSecretStore` from `@pulse/security`; `PremiereCepHostAdapter` from `./premiere-host-adapter.js`.
- Produces:
  - `PremierePanelRuntime` (`start()`, `stop()`, `startPairing()`, `revokeClient()`, `rescanEffects()`, `resolveApproval()`, `setConfirmMutations()`, `setAllowDestructive()`, `toggleLock()`, `undoLast()`, `getSnapshot()`, `subscribe()`).
  - Production CEP 12 bundle in `apps/pulse-premiere/cep-plugin/dist/cep/` (`CSXS/manifest.xml`, Chrome 99 IIFE `index.html` without `type="module"`/`crossorigin`, `panel-runtime.cjs`, `host/pulse-premiere-host.jsx`).
  - `apps/pulse-premiere/scripts/dev-deploy-win.ps1` copying `dist/cep` to `%APPDATA%\Adobe\CEP\extensions\com.pulse.premiere` and optionally setting `CSXS.11`/`CSXS.12` `PlayerDebugMode=1`.

- [ ] **Step 1: Write failing tests in `apps/pulse-premiere/cep-plugin/tests/premiere-panel-runtime.test.ts`**

  Assert:
  - `PremierePanelRuntime` starts `PulsePanelServer` on `127.0.0.1` (`port: 0` in tests, `DEFAULT_PORTS.premiere = 19421` in `App.tsx`), writes discovery entry with `app: "premiere"`, pairs/revokes clients, enforces Confirm Mode approval/reject/timeout + `ActionLogEntry` streaming, and dispatches `undoLast()` to guarded `premiere.checkpoint_sequence` (`action: "undo"`).
  - Built `dist/cep/index.html` contains classic deferred `<script defer src="./assets/...">` with ZERO `type="module"` or `crossorigin` attributes (CEP 12 `file://` CORS guard).
  - Built `dist/cep/CSXS/manifest.xml` targets `PPRO` `[24.0,99.9]`, includes `--enable-nodejs` and `--mixed-context`, and declares `com.pulse.premiere`.

- [ ] **Step 2: Run test to verify it fails**

  Run: `pnpm --filter @pulse/premiere-cep-plugin test`
  Expected: FAIL.

- [ ] **Step 3: Implement CEP 12 manifest, Vite IIFE config, `PremierePanelRuntime`, `App.tsx`, `dev-deploy-win.ps1`, and smoke checklist**

  Mirror `apps/pulse-ae/cep-plugin`'s proven CEP 12 Vite/esbuild setup (`target: "chrome99"`, `format: "iife"`, `panel-runtime.cjs`, graphite `#0f0f10` canvas in `index.html` & `App.tsx`).

- [ ] **Step 4: Build, typecheck, and run tests**

  Run: `pnpm --filter @pulse/premiere-cep-plugin build; pnpm --filter @pulse/premiere-cep-plugin typecheck; pnpm --filter @pulse/premiere-cep-plugin test`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add apps/pulse-premiere/cep-plugin apps/pulse-premiere/scripts docs/guides/premiere-2025-smoke-checklist.md
  git commit -m "feat(pulse-premiere): add CEP 12 panel runtime, shared unslop UI integration, and Win11 deploy script"
  ```

---

### Task 7: `apps/pulse-premiere/mcp-server` (`@pulse/premiere-mcp`) & Full M2 E2E Contract Verification

**Files:**

- Create: `apps/pulse-premiere/mcp-server/package.json`
- Create: `apps/pulse-premiere/mcp-server/tsconfig.json`
- Create: `apps/pulse-premiere/mcp-server/tsconfig.test.json`
- Create: `apps/pulse-premiere/mcp-server/src/index.ts`
- Create: `apps/pulse-premiere/mcp-server/src/tools.ts`
- Create: `apps/pulse-premiere/mcp-server/src/cli.ts`
- Test: `apps/pulse-premiere/mcp-server/tests/premiere-mcp-tools.test.ts`
- Test: `apps/pulse-premiere/mcp-server/tests/m2-e2e-contract.test.ts`
- Modify: `docs/superpowers/plans/2026-12-27-pulse-master-roadmap.md` (update M1/M2 status pointers)

**Interfaces:**

- Consumes: `PREMIERE_METHODS` + all 16 Premiere & Media/SFX Zod schemas from `@pulse/protocol`; `PulseAgentClient`, `WindowsDpapiSecretStore` from `@pulse/security`; `FfmpegRunner`, `MediaProber`, `detectSilences`, `detectBeats`, `detectScenes`, `analyzeLoudness`, `transcribeAudio`, `SfxCatalog`, `validateEditPlan` from `@pulse/media-engine`.
- Produces:
  - `createPremiereMcpServer({ invoker, mediaServices?, name?, version? })` registering **23 focused tools**:
    - **16 Premiere Pro bridge tools**: `premiere_health_check`, `premiere_get_project_state`, `premiere_get_timeline_state`, `premiere_checkpoint_sequence`, `premiere_import_media`, `premiere_create_sequence`, `premiere_manage_tracks`, `premiere_place_clips`, `premiere_edit_clips`, `premiere_razor_timeline`, `premiere_set_clip_motion`, `premiere_apply_effect_or_transition`, `premiere_manage_markers`, `premiere_create_caption_track`, `premiere_capture_frame` (returns native MCP `image` block + text metadata), `premiere_export_sequence`.
    - **7 Local Media & SFX Engine tools**: `media_probe`, `media_detect_silences`, `media_detect_beats`, `media_detect_scenes`, `media_analyze_loudness`, `media_search_sfx` (supports optional `downloadItemId` + `targetDir` with license & SHA-256 verification), and `media_transcribe`.
  - `dist/cli.js` (`pulse-premiere-mcp` binary): `stdio` transport, `--client-id` / `PULSE_CLIENT_ID`, `--discovery-file`, zero `stdout` writes, Windows `stdin` EOF clean shutdown, read-only retry on `ERR_HOST_UNREACHABLE` (NEVER auto-retry `mutate`/`destructive`).

- [ ] **Step 1: Write failing tests (`premiere-mcp-tools.test.ts` & `m2-e2e-contract.test.ts`)**

  Assert:
  - All 23 tools register cleanly with exact MCP annotations (`readOnlyHint`, `destructiveHint`).
  - `premiere_capture_frame` returns a native MCP `image` content block (`mimeType: "image/png"`, `data: base64`) plus JSON summary text.
  - Actionable error hints for `ERR_HOST_UNREACHABLE`, `ERR_AUTH_REVOKED`, `ERR_PERMISSION_DENIED`, `ERR_APPROVAL_TIMEOUT`, and `ERR_DEPENDENCY_MISSING` (e.g., instructing user how to install FFmpeg / Whisper).
  - Never retries `mutate` or `destructive` tools on transport disconnect; never writes stray logs to `stdout`.
  - Full M2 E2E contract test (`m2-e2e-contract.test.ts`):
    - Spins up `PremierePanelRuntime` on `127.0.0.1:0` with `MemorySecretStore` + mocked `evalScript` Premiere host, pairs `antigravity`, connects real `PulseAgentClient` → `createPremiereMcpServer` over `InMemoryTransport` MCP client.
    - Executes real end-to-end flow: `premiere_health_check` → `media_detect_silences` (via injected mock PCM/FFmpeg) → `premiere_checkpoint_sequence` → `premiere_place_clips` (batch) → Confirm Mode rejects `premiere_edit_clips` (`remove`) with `ERR_PERMISSION_DENIED` & logs `blocked` → approves next mutation → `premiere_capture_frame` returns real opaque PNG `image` block → asserts full Action Log & zero leaked temp files.

- [ ] **Step 2: Run tests to verify they fail**

  Run: `pnpm install; pnpm --filter @pulse/premiere-mcp test`
  Expected: FAIL.

- [ ] **Step 3: Implement `index.ts`, `tools.ts`, `cli.ts`, and update roadmap status**

- [ ] **Step 4: Run full monorepo verification gate**

  Run: `pnpm build; pnpm typecheck; pnpm lint; pnpm test; pnpm format:check`
  Expected: 100% PASS across all 8 workspace packages (`@pulse/protocol`, `@pulse/security`, `@pulse/panel-ui`, `@pulse/media-engine`, `@pulse/ae-cep-plugin`, `@pulse/ae-mcp`, `@pulse/premiere-cep-plugin`, `@pulse/premiere-mcp`), zero lint/type/format issues.

- [ ] **Step 5: Commit**

  ```bash
  git add apps/pulse-premiere/mcp-server docs/superpowers/plans/2026-12-27-pulse-master-roadmap.md pnpm-lock.yaml
  git commit -m "feat(pulse-premiere): add @pulse/premiere-mcp server (16 PR + 7 media/SFX tools) and M2 E2E suite"
  ```
