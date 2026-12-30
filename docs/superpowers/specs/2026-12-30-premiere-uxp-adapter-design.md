# Premiere Pro 2025+ UXP Host Adapter (`PremiereUxpHostAdapter`) Design

**Date:** 2026-12-30  
**Issue:** [#7 — PremiereUxpHostAdapter for Adobe Premiere Pro 2025+ (Parallel Runtime Alongside CEP 12)](https://github.com/wanngxuanji/Pulse/issues/7)  
**Target Version:** `v2.0.0-alpha.1` (preview release pending live UDT smoke test on Premiere Pro `25.6+`), graduating to `v2.0.0` after real-host verification  
**Status:** Proposed for approval

---

## 1. Intent & Why

Pulse currently controls Adobe Premiere Pro through a CEP 12 extension (`apps/pulse-premiere/cep-plugin`) bridging into legacy ES3 ExtendScript (`CSInterface.evalScript`). ExtendScript is single-threaded, requires string JSON serialization across the CEP/host boundary, lacks native async APIs, cannot group a multi-step `premiere_batch_execute` call into a single `Ctrl+Z` undo entry, and depends on undocumented QE DOM hooks that Adobe is deprecating.

Premiere Pro `25.6+` promoted **Adobe UXP (Unified Extensibility Platform)** to General Availability (`require("premierepro")`). UXP runs JavaScript in-process with async C++ host bindings and exposes `project.lockedAccess` + `project.executeTransaction` for true atomic undo groups.

From the AI agent's perspective, MCP tool latency is already `< 5 ms` over Pulse's HKDF-SHA256 loopback session and LLM reasoning remains the dominant latency factor. Adding `PremiereUxpHostAdapter` does not change MCP tool signatures or agent workflows; its concrete gains are:

1. **True atomic undo (`supportsAtomicUndoGroup: true`)** for mutations and `premiere_batch_execute`.
2. **Non-blocking async DOM execution** without stalling the Premiere UI thread during large project/timeline inspections.
3. **Parallel forward compatibility** so Pulse supports Premiere Pro `25.6+` UXP alongside CEP 12 (`25.0+`) without breaking existing users.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals

- Produce a **Phase 0 Premiere Pro `25.6+` UXP API Parity Audit** (`docs/architecture/premiere-uxp-parity-audit.md`) mapping all 23 `PREMIERE_METHODS` (`supported`, `partial`, `unsupported`) with exact UXP DOM calls and fallback behavior.
- Add a new workspace package `apps/pulse-premiere/uxp-plugin` (`@pulse/premiere-uxp-plugin`) implementing:
  - `manifest.json` (`manifestVersion: 5`, `host.app: "premierepro"`, `minVersion: "25.6.0"`).
  - `PremiereUxpHostAdapter` conforming to `@pulse/protocol`'s `HostAdapter` (`adapterKind: "uxp"`, `supportsAtomicUndoGroup: true`).
  - `PulseUxpBridge` (Node.js Local Sidecar Bridge) reusing `PulsePanelServer`, DPAPI/Keychain `SecretStore`, HKDF-SHA256 handshake, `ReplayGuard`, Approval Gate, Action Log, `vision-handoff`, and local `.mogrt`/LUT asset cache.
  - UXP Dark Studio panel UI compatible with UXP's CSS subset.
- Add `--runtime <cep|uxp>` to `pulse setup`, a `pulse uxp-bridge` command, and UXP/Premiere `>= 25.6` / UDT diagnostics in `pulse doctor`.
- Keep **CEP 12 (`apps/pulse-premiere/cep-plugin`) untouched and default** across Windows 11, macOS, and Ubuntu CI.

### Non-Goals

- Removing or deprecating CEP 12 in `v2.0.0`.
- Rewriting `@pulse/premiere-mcp` tool schemas or changing MCP tool names/arguments.
- Adding UXP support for After Effects (After Effects does not ship a Premiere-equivalent UXP DOM).
- Faking unsupported UXP capabilities with silent no-ops.

### Anti-Goals

- **No silent stubs:** Any method unavailable on Premiere Pro `25.6` UXP (or missing on a specific host build) must return an explicit `PulseError("ERR_UNSUPPORTED", ...)` explaining the gap and recommending CEP 12 when needed.
- **No security downgrade:** Zero unauthenticated loopback sockets, zero raw secret logging, zero `node-gyp` native addons, and zero bypass of `confirmMutations` / `allowDestructive` approval gates.
- **No breaking tuple schemas:** Every new Zod schema in `@pulse/protocol` must remain `z.tuple(...)`-free for Antigravity/Gemini MCP compatibility.
- **No global skill pollution:** CLI setup continues to isolate skills to the project unless explicitly scoped by the user.

---

## 3. Constraints

- **Host environment reality:** The current development workstation runs Premiere Pro `25.0.0.61` without Adobe UXP Developer Tool (`UDT`), while Adobe UXP GA requires Premiere Pro `25.6+` and `UDT >= 2.2.1`. All adapter logic, transaction handling, bridge protocol, security boundaries, and CLI workflows must therefore be fully covered by deterministic unit, contract, and loopback integration tests on 3-OS CI; real-host UDT smoke testing is documented as a release gate between `v2.0.0-alpha.1` and `v2.0.0` GA.
- **UXP sandbox limitations:**
  - Cannot bind a Node.js WebSocket server (`ws.Server`). Can only open outbound browser-standard `WebSocket` connections declared in `manifest.json`.
  - Cannot spawn `powershell.exe` (Windows DPAPI), `/usr/bin/security` (macOS Keychain), `ffmpeg`, or `ffprobe`.
  - Cannot freely traverse system-wide Premiere asset folders (`Motion Graphics Templates`, `Lumetri LUTs`) without interactive user file pickers.
- **Monorepo standards:** TypeScript strict mode, ESM, Vitest, ESLint, Prettier, Turbo 11-package build/test pipeline passing on `windows-latest`, `macos-latest`, and `ubuntu-latest`.

---

## 4. Approaches Considered

### Option A — Local Sidecar Bridge (`PulseUxpBridge`) _(Selected)_

```text
AI Agent (Antigravity / Claude Code / Codex)
   │  stdio MCP (32 Premiere tools + pulse://premiere/live-context)
   ▼
@pulse/premiere-mcp  (unchanged, PulseAgentClient)
   │  ws://127.0.0.1:19421  (HKDF-SHA256 + AES-256-GCM + ReplayGuard)
   ▼
PulseUxpBridge (Node.js sidecar — reuses PulsePanelServer + DPAPI/Keychain + AssetScanner + VisionHandoff)
   │  ws://127.0.0.1:19423  (internal loopback, HMAC-SHA256 authenticated via 0600 session file)
   ▼
UXP Panel inside Premiere Pro 25.6+ (WebSocket client + PremiereUxpHostAdapter -> require("premierepro"))
```

- **Pros:**
  - Zero code duplication of `PulsePanelServer`, DPAPI/Keychain keystore, Approval Gate, Action Log, `vision-handoff`, or `.mogrt`/LUT cache.
  - Zero changes to `@pulse/premiere-mcp` client/server lifecycle; reloading MCP in Antigravity never causes `EADDRINUSE` races.
  - Supports strict single-active-agent control (optional exclusive active session / visible connected client indicator + one-click revoke) while keeping clean reconnection semantics.
  - Allows merging UXP `VideoFilterFactory` / `TransitionFactory` results with Node filesystem `.mogrt`/LUT/preset scans in `premiere.list_installed_assets`.
- **Trade-offs:**
  - Requires running a lightweight local bridge process (`pulse uxp-bridge`) alongside Premiere Pro when using `--runtime uxp`.

### Option B — Embed WebSocket Server Directly in `pulse-premiere-mcp --runtime uxp` _(Rejected)_

- **Pros:** One fewer process.
- **Cons:** Breaks `@pulse/premiere-mcp`'s client architecture, causes `EADDRINUSE` port collisions during MCP reload overlap or multi-window IDE sessions, forces duplicating pairing/approval/action-log/DPAPI state outside `PulsePanelServer`, and leaves the UXP Panel offline whenever no MCP stdio process is active.

---

## 5. Detailed Component Design

### 5.1 Phase 0 API Parity Audit (`docs/architecture/premiere-uxp-parity-audit.md`)

Maps all **23 `PREMIERE_METHODS`** against Premiere Pro `25.6+` UXP APIs (`require("premierepro")`):

| Parity Status         | Methods                                                                                                                                                                                                                                                              | Implementation Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| :-------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Supported (`14`)**  | `health_check`, `get_project_state`, `get_timeline_state`, `get_live_context`, `get_edit_context`, `import_media`, `create_sequence`, `checkpoint_sequence`, `manage_tracks`, `place_clips`, `edit_clips`, `manage_markers`, `inspect_clip_effects`, `batch_execute` | Uses `ppro.Project.getActiveProject()`, `Sequence`, `SequenceEditor.getEditor(seq)`, `Markers.getMarkers()`, `ComponentChain`, `ComponentParam`, `TickTime`, wrapped in `project.lockedAccess()` + `project.executeTransaction()`. `batch_execute` runs all mutating steps inside **one** atomic transaction with `$steps[i].*` reference resolution and fail-closed destructive guards.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Partial (`6`)**     | `list_installed_assets`, `set_clip_motion`, `apply_effect_or_transition`, `razor_timeline`, `export_sequence`, `capture_frame`                                                                                                                                       | `list_installed_assets`: combines UXP `VideoFilterFactory` + `TransitionFactory` with sidecar filesystem cache for `.mogrt`/LUTs/presets.<br>`set_clip_motion`: mutates `Motion` / `Opacity` / `Volume` `ComponentParam` values & keyframes via `createSetValueAction` / `createAddKeyframeAction` (host-dependent easing curves return explicit notes).<br>`apply_effect_or_transition`: supports video filters (`VideoFilterFactory.createComponent`) and video transitions (`TransitionFactory.createVideoTransition`); audio QE-only transitions/effects return `ERR_UNSUPPORTED` when unavailable.<br>`razor_timeline`: supports splitting clips via UXP `SequenceEditor` / clip trim+duplicate transaction when available, otherwise `ERR_UNSUPPORTED`.<br>`export_sequence` & `capture_frame`: uses `EncoderManager` / `Exporter` when exposed by the host build, with explicit `ERR_UNSUPPORTED` when frame-PNG export or preset direct export is absent on that `25.6.x` build. |
| **Unsupported (`3`)** | `place_mogrt`, `create_caption_track`, `capture_clip` (when direct H.264 preset export is unavailable)                                                                                                                                                               | Premiere Pro `25.6` UXP does not expose complete programmatic MOGRT import/text-property mutation or native caption-stream creation. Adapter fails cleanly with `PulseError("ERR_UNSUPPORTED", ...)` noting CEP 12 fallback (`--runtime cep`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### 5.2 `@pulse/protocol` Additions (Backwards-Compatible, Tuple-Free)

- Export `PremiereRuntimeSchema = z.enum(["cep", "uxp"])` and `type PremiereRuntime`.
- Export `UxpBridgeMessageSchema` discriminated union for the internal loopback channel (`127.0.0.1`) between `PulseUxpBridge` and the UXP Panel:
  - `uxp_hello` (`protocolVersion`, `panelNonce`, `hostVersion`, `capabilities`)
  - `uxp_challenge` (`bridgeNonce`, `bridgeMac`)
  - `uxp_auth` (`panelMac`)
  - `uxp_ready` (`sessionId`)
  - `uxp_rpc_request` (`id`, `method`, `params`, `ctx`)
  - `uxp_rpc_response` (`id`, `ok`, `result` / `error`)
  - `uxp_event` (`event`, `payload` — e.g., `live_context_changed`)
  - `uxp_panel_state` (bridge → UXP panel UI snapshot: connection state, paired/connected clients, action logs, pending approval, active pairing code)
  - `uxp_panel_command` (UXP panel UI → bridge: `start_pairing`, `cancel_pairing`, `revoke_client`, `resolve_approval`, `set_confirm_mutations`, `set_allow_destructive`, `approve_all_window`, `clear_logs`, `scan_assets`)
- Keep all existing `HostCapabilitiesSchema` and `PREMIERE_METHODS` schemas unchanged.

### 5.3 `apps/pulse-premiere/uxp-plugin` (`@pulse/premiere-uxp-plugin`)

Clean internal separation into 4 focused modules:

1. **`src/premiere-uxp-api.ts`** — Typed facade interface (`PremiereUxpApi`) matching Premiere Pro `25.6+` `require("premierepro")` surface (`Project`, `Sequence`, `SequenceEditor`, `TickTime`, `Markers`, `VideoFilterFactory`, `TransitionFactory`, `EncoderManager`, `Exporter`) plus runtime loader `loadPremiereUxpApi()` for the real UXP environment.
2. **`src/premiere-uxp-host-adapter.ts`** — `PremiereUxpHostAdapter` implementing `HostAdapter`:
   - Reports `adapterKind: "uxp"`, `supportsAtomicUndoGroup: true`, `supportsSequenceSnapshot: true`, `canEnumerateInstalledEffects`, and `canCaptureFrame` dynamically probed from `PremiereUxpApi`.
   - Validates every method's params/results against `@pulse/protocol` Zod schemas and enforces NUL-byte rejection.
   - Wraps mutations and `premiere.batch_execute` inside `project.lockedAccess()` + `project.executeTransaction()`.
   - Reuses the exact `$steps[i].<path>` / `$<id>.<path>` chaining rules, prototype-key blocking (`__proto__`, `prototype`, `constructor`), and fail-closed destructive action guards from CEP.
   - Returns structured `PulseError("ERR_UNSUPPORTED", ...)` for methods not exposed by UXP `25.6`.
3. **`src/uxp-bridge-server.ts` & `src/uxp-bridge-adapter.ts`** — Node.js Local Sidecar Bridge:
   - Generates a cryptographically random 32-byte per-run `bridgeSecret`, writes `uxp-bridge-session.json` (`0o600` on POSIX, user-private directory under `~/.pulse/`), and binds a WebSocket server strictly to `127.0.0.1` (default port `19423`, verifying `req.socket.remoteAddress` is loopback and rejecting cross-origin `Origin` headers).
   - Performs mutual HMAC-SHA256 challenge-response (`uxp_hello` → `uxp_challenge` → `uxp_auth` → `uxp_ready`) using `timingSafeEqual`; allows only **1 active UXP panel connection** at a time (closing stale sockets cleanly).
   - Implements `UxpBridgeHostAdapter` (`HostAdapter`) forwarding RPC calls to the authenticated UXP panel, merging local `scanLocalPremiereAssets()` results on `premiere.list_installed_assets`, and passing `capture_frame` PNG buffers through `@pulse/security`'s `writeVisionHandoffFile()` when `transferMode === "file"`.
   - Hosts `PulsePanelServer` on `127.0.0.1:19421` (using OS DPAPI/Keychain `SecretStore`), enforces `resolvePremiereMethodTier`, relays `live_context_changed` events to `PulsePanelServer.broadcastNotification(...)`, and pushes UI state snapshots to the UXP panel for interactive Pairing / Approval / Action Log controls.
   - Cleans up `uxp-bridge-session.json`, zeroes `bridgeSecret.fill(0)`, and shuts down sockets cleanly on `stop()` / `SIGINT` / `SIGTERM`.
4. **`src/uxp-panel-client.ts` & `uxp-bundle/`** — UXP Panel runtime & bundle:
   - `uxp-bundle/manifest.json` (`manifestVersion: 5`, `id: "com.pulse.premiere.uxp"`, `host.app: "premierepro"`, `minVersion: "25.6.0"`, loopback network permissions).
   - `UxpPanelClient` connecting over browser-standard `WebSocket` to `ws://127.0.0.1:<bridgePort>`, authenticating with a pure-JS/WebCrypto HMAC-SHA256 helper (zero Node.js dependencies inside the UXP sandbox!), dispatching incoming RPCs to `PremiereUxpHostAdapter`, adaptive live-context polling, and rendering the Dark Studio UI (`index.html`, `panel.css`, bundled JS via `esbuild`).

### 5.4 `@pulse/cli` (`tools/installer`)

- `pulse setup`:
  - Add `--runtime <cep|uxp>` (default: `cep`).
  - When `--runtime cep`: 100% existing behavior unchanged.
  - When `--runtime uxp`: stages `apps/pulse-premiere/uxp-plugin/dist/uxp-bundle` into the Pulse UXP staging directory (`<homeDir>/.pulse/uxp/com.pulse.premiere.uxp`), skips CEP deploy for Premiere (still deploys AE CEP if `after-effects` is included), merges MCP config cleanly (still pointing to `pulse-premiere-mcp`!), and prints exact UDT load + `pulse uxp-bridge` startup instructions.
- `pulse uxp-bridge`:
  - New CLI command launching `PulseUxpBridge` (`--port <19421>`, `--bridge-port <19423>`, `--json`).
- `pulse doctor`:
  - Adds non-blocking diagnostic checks for Premiere Pro UXP readiness (`Premiere >= 25.6.0`, Adobe UXP Developer Tool presence, staged UXP bundle presence, and UXP bridge session status) while keeping exit code `0` on healthy CEP 12 setups (e.g., Premiere `25.0.0.61`).

---

## 6. Testing & Verification Strategy

- **Unit & Contract Tests (`@pulse/premiere-uxp-plugin`):**
  - Mock `PremiereUxpApi` harness verifying all 23 `PREMIERE_METHODS` (14 supported + 6 partial + 3 explicit `ERR_UNSUPPORTED`), atomic `lockedAccess` + `executeTransaction` grouping, `$steps[i].*` resolution, prototype-pollution & destructive-tier guards, and NUL-byte rejection.
  - Loopback integration tests exercising the full chain: `PulseAgentClient` → `PulsePanelServer` (HKDF-SHA256) → `PulseUxpBridge` → HMAC-authenticated `UxpPanelClient` → `PremiereUxpHostAdapter` (including live-context push, approval gate approve/deny, asset scanner merge, vision handoff, bad MAC rejection, non-loopback/Origin rejection, and graceful shutdown cleanup).
  - Manifest v5 structural validation test (`manifestVersion === 5`, `host.app === "premierepro"`, `minVersion === "25.6.0"`, loopback-only domain allowlist).
- **Protocol & CLI Tests:**
  - `@pulse/protocol`: schema tests + tuple-free regression guard.
  - `@pulse/cli`: `--runtime uxp` setup dry-run/staging, `pulse uxp-bridge` argument parsing, `pulse doctor` UXP version/UDT diagnostics across Windows & macOS paths.
- **CI Verification:**
  - Full 11-package `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, plus 3-OS GitHub Actions CI (`windows-latest`, `macos-latest`, `ubuntu-latest`).
- **Release Gate:**
  - Merge via `--no-ff` to `main` and cut pre-release **`v2.0.0-alpha.1`** once 3-OS CI is green (leaving Issue #7 checklist item for real-host UDT smoke test noted until verified on Premiere Pro `25.6+` + UDT `2.2.1+`, at which point `v2.0.0` GA is tagged).
