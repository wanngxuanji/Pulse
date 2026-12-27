# Pulse M1 — Shared Panel UI & `pulse-ae` End-to-End Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the shared dark-studio React panel UI (`@pulse/panel-ui`) with live Action Log, Pairing Wizard, Effect/Plugin Browser, and Confirm Mode, plus the complete **Pulse After Effects** vertical slice (`apps/pulse-ae/cep-plugin` + `apps/pulse-ae/mcp-server`) so AI agents can inspect all installed AE effects/plugins, build and animate compositions with atomic `UndoGroup` safety, capture preview frames for multimodal vision, and stream every step live in the After Effects 2025 panel.

**Architecture:** Extend `@pulse/protocol` with AE domain & approval schemas and add an optional `approvalGate` to `PulsePanelServer` (`@pulse/security`). Build `@pulse/panel-ui` as a standalone React 19 + CSS-token dark-studio component library (zero runtime dependency on Adobe APIs so both `pulse-ae` and future `pulse-premiere` share 100% of the UI). Build `apps/pulse-ae/cep-plugin` with a strict TS→ES3 ExtendScript host bundle behind `AeHostAdapter` (`CSInterface.evalScript` bridge) wired to `PulsePanelServer` (`127.0.0.1:19422`), and expose typed AE + multimodal vision tools via `@pulse/ae-mcp` (`@modelcontextprotocol/sdk` over `stdio`) connecting through `PulseAgentClient`.

**Tech Stack:** TypeScript 5.9 (`strict: true`), Node.js >=20, `pnpm` workspaces, Turborepo, React 19, Vite, `esbuild`, `@modelcontextprotocol/sdk`, Zod, Vitest, `@testing-library/react`, `jsdom`, Adobe CEP 12 / ExtendScript ES3 (After Effects 2025).

**Spec:** [2026-12-27-pulse-architecture-design.md](file:///d:/Code%20Project/Pulse/docs/superpowers/specs/2026-12-27-pulse-architecture-design.md)

## Global Constraints

- Target v1 platform is Windows 11 + Adobe After Effects 2025 (v25.x), keeping OS path/keystore abstractions cross-platform ready for macOS.
- Node.js >=20 baseline; zero native C++ (`node-gyp`) dependencies in core packages or CEP bundles.
- All loopback sockets bind strictly to `127.0.0.1` (default AE port `19422`), enforce encrypted AES-256-GCM + HMAC-SHA256 envelopes, reject browser `Origin` headers, and persist per-agent secrets via `WindowsDpapiSecretStore` (never plaintext in repo/logs).
- Every AE host script executes in ExtendScript ES3: compiled `.jsx` bundles must contain zero ES6+ syntax (`const`, `let`, arrow functions, `class`, template literals) and use `matchName`s for UI-language independence and 1-based AE item/layer indexing.
- Every AE mutating host call MUST wrap mutations in `app.beginUndoGroup("Pulse: <method>")` / `try { ... } finally { app.endUndoGroup() }`.
- Every `packages/*` and `apps/*/*` workspace must have `tsconfig.test.json` wired to `"typecheck": "tsc -p tsconfig.test.json --noEmit"` while `"build"` emits only `src/` into `dist/`.
- Never write to global agent directories (`~/.claude`, `~/.gemini`, `~/.codex`, `~/.agents`) or modify `.agents/skills/` / `docs/reference-skills/`.
- All MCP `stdio` server logs must go exclusively to `stderr` (never `stdout`).

## Review Focus

- **ES6 syntax leaking into compiled ExtendScript (`pulse-ae-host.jsx`):** Any `const`, `let`, `=>`, `class`, or template literal in the bundled `.jsx` causes After Effects 2025 to fail silently on load → pinned by an automated ES3 syntax audit test on the built `.jsx` artifact (Task 3).
- **`evalScript` returning raw `"EvalScript error."` or leaving `UndoGroup` open on throw:** An uncaught exception mid-mutation corrupts AE's undo stack and returns raw CEP error strings → pinned by verifying `try/finally` `endUndoGroup()` cleanup in ExtendScript sources and mapping `"EvalScript error."` / malformed JSON to typed `PulseError("ERR_HOST_EXECUTION")` in `AeCepHostAdapter` (Task 3).
- **Confirm Mode reject/timeout leaving UI & client out of sync:** When Confirm Mode is enabled and the user clicks Reject or fails to respond within timeout, the server must NOT run `adapter.execute`, must emit `ActionLogEntry` with `status: "blocked"`, must clear the pending approval prompt in UI, and must return `ERR_PERMISSION_DENIED` or `ERR_APPROVAL_TIMEOUT` (Tasks 1, 2, 6).
- **Frame capture mutating AE viewport resolution or leaking temp files:** If `ae.capture_frame` lowers `comp.resolutionFactor` for preview (`scale: 0.5`) and `saveFrameToPng` fails or times out, `finally` must restore original `resolutionFactor` and unlink temp PNGs after reading base64 (Tasks 3, 4).
- **MCP `stdio` corruption by stray `stdout` output:** Any accidental `console.log` inside `@pulse/ae-mcp` breaks JSON-RPC framing in Claude Code / Antigravity / Codex → pinned by testing live `stdio`/transport framing cleanly and forbidding `stdout` writes in MCP server tests (Tasks 5, 6).

---

## File Map (M1)

```text
Pulse/
├── packages/
│   ├── protocol/
│   │   ├── src/
│   │   │   ├── ae.ts                            # AE domain Zod schemas (effects, comp, layer, properties, capture)
│   │   │   ├── approval.ts                      # Confirm Mode approval request/decision schemas
│   │   │   └── index.ts                         # Re-export AE & approval types
│   │   └── tests/ae-protocol.test.ts
│   ├── security/
│   │   ├── src/transport/panel-server.ts        # Add optional approvalGate + destructive tier guard + blocked ActionLog
│   │   └── tests/approval-gate.test.ts
│   └── panel-ui/
│       ├── package.json
│       ├── tsconfig.json
│       ├── tsconfig.test.json
│       ├── vitest.config.ts
│       ├── src/
│       │   ├── index.ts                         # Barrel exports
│       │   ├── styles/tokens.css                # Dark studio Spectrum-harmonized CSS tokens + Pulse gradient accent
│       │   ├── types.ts                         # PanelControllerProps & UI state types
│       │   ├── components/
│       │   │   ├── PanelShell.tsx               # App header, logo, connection pill, tab bar, pending approval banner
│       │   │   ├── ActionLogView.tsx            # Live Action Log stream, search/filter, expandable details, Undo, export
│       │   │   ├── PluginCatalogView.tsx        # Searchable AE/PR effect & plugin browser, matchName copy, Rescan
│       │   │   └── SecuritySettingsView.tsx     # Pairing Key+PIN wizard, paired agents revoke, Confirm Mode & Destructive toggles
│       └── tests/panel-ui.test.tsx
└── apps/
    └── pulse-ae/
        ├── cep-plugin/
        │   ├── package.json
        │   ├── tsconfig.json
        │   ├── tsconfig.test.json
        │   ├── vite.config.ts                   # Builds CEP panel webview + copies CSXS/manifest.xml + host.jsx
        │   ├── CSXS/manifest.xml                # CEP 12 manifest (AEFT 24.0+, --enable-nodejs, --mixed-context)
        │   ├── host/
        │   │   ├── build-host.mjs               # Compiles host/src/entry.ts -> dist/cep/host/pulse-ae-host.jsx (ES3-safe)
        │   │   └── src/
        │   │       ├── json-es3.ts              # Deterministic ES3 JSON stringify/parse helpers
        │   │       ├── introspect.ts            # health_check, get_project_state, list_effects, get_comp_detail, get_layer_properties
        │   │       ├── mutate.ts                # UndoGroup-wrapped create_comp, add_layer, apply_effect, set_property, undo_last
        │   │       ├── vision.ts                # capture_frame via saveFrameToPng with resolutionFactor restore in finally
        │   │       └── entry.ts                 # Global __pulseAeDispatch(jsonPayload) entry point
        │   ├── src/
        │   │   ├── index.html
        │   │   ├── main.tsx
        │   │   ├── App.tsx                      # Connects @pulse/panel-ui <-> AePanelRuntime
        │   │   ├── ae-host-adapter.ts           # Implements HostAdapter over CSInterface.evalScript + temp frame cleanup
        │   │   └── panel-runtime.ts             # Owns PulsePanelServer (127.0.0.1:19422), DPAPI store, approval queue, pairing
        │   └── tests/
        │       ├── host-es3.test.ts             # Static ES3 audit + AeCepHostAdapter evalScript/error/capture tests
        │       └── panel-runtime.test.ts        # Runtime pairing, approval gate, action log, and server lifecycle tests
        ├── mcp-server/
        │   ├── package.json                     # bin: { "pulse-ae-mcp": "./dist/cli.js" }
        │   ├── tsconfig.json
        │   ├── tsconfig.test.json
        │   ├── src/
        │   │   ├── index.ts                     # Exports createAeMcpServer(...)
        │   │   ├── tools.ts                     # 11 typed MCP tool definitions & handlers (incl. multimodal image capture)
        │   │   └── cli.ts                       # stdio runner (--client-id / PULSE_CLIENT_ID, stderr-only logging)
        │   └── tests/
        │       ├── ae-mcp-tools.test.ts         # Tool schema, error hint, multimodal image block, no-stdout tests
        │       └── m1-e2e-contract.test.ts      # Full MCP Client <-> @pulse/ae-mcp <-> WS/AES/HMAC <-> PanelServer <-> MockAeHost
        └── scripts/
            └── dev-deploy-win.ps1               # Dev symlink/copy CEP bundle + CSXS.11/12 PlayerDebugMode helper
├── docs/guides/ae-2025-smoke-checklist.md       # Step-by-step live Windows 11 + After Effects 2025 verification guide
```

---

### Task 1: `@pulse/protocol` AE Domain Schemas & `@pulse/security` Confirm Mode / Destructive Gate

**Files:**

- Create: `packages/protocol/src/ae.ts`
- Create: `packages/protocol/src/approval.ts`
- Modify: `packages/protocol/src/index.ts`
- Test: `packages/protocol/tests/ae-protocol.test.ts`
- Modify: `packages/security/src/transport/panel-server.ts`
- Modify: `packages/security/src/index.ts`
- Test: `packages/security/tests/approval-gate.test.ts`

**Interfaces:**

- Consumes: Existing `@pulse/protocol` (`PulseError`, `PermissionTier`, `ActionLogEntry`, `HostCapabilities`) and `@pulse/security` (`PulsePanelServer`).
- Produces:
  - `@pulse/protocol`:
    - `AE_METHODS` const object listing all 11 canonical RPC method names: `ae.health_check`, `ae.get_project_state`, `ae.list_effects`, `ae.get_comp_detail`, `ae.get_layer_properties`, `ae.create_comp`, `ae.add_layer`, `ae.apply_effect`, `ae.set_property`, `ae.undo_last`, `ae.capture_frame`.
    - Zod schemas & types: `AeEffectInfoSchema`, `AePropertyNodeSchema`, `AeCompSummarySchema`, `AeLayerSummarySchema`, `AeProjectStateSchema`, `AeCreateCompParamsSchema`, `AeAddLayerParamsSchema`, `AeApplyEffectParamsSchema`, `AeSetPropertyParamsSchema`, `AeCaptureFrameParamsSchema`, `AeCaptureFrameResultSchema`, `ApprovalDecisionSchema` (`"approve" | "approve_5m" | "reject"`), `ApprovalRequestSchema` (`{ requestId, clientId, method, tier, summary, paramsPreview, requestedAt }`).
  - `@pulse/security`:
    - `export type ApprovalGate = (req: ApprovalRequest) => Promise<ApprovalDecision>`
    - Extend `PulsePanelServerOptions` with optional `confirmMutations?: boolean` (default `false`), `allowDestructive?: boolean` (default `false`), `approvalTimeoutMs?: number` (default `60_000`), and `approvalGate?: ApprovalGate`; plus runtime setters on `PulsePanelServer`: `setConfirmMutations(enabled: boolean): void`, `setAllowDestructive(enabled: boolean): void`, `grantFiveMinuteApproval(): void`.

- [ ] **Step 1: Write failing tests for AE protocol schemas and `PulsePanelServer` approval/destructive gates (Review Focus #3)**

Create `packages/protocol/tests/ae-protocol.test.ts` verifying:

1. `AeEffectInfoSchema` parses built-in and third-party effects (`{ displayName: "S_Glow", matchName: "S_Glow", category: "Sapphire Lighting", version: "17.0", isThirdParty: true }`).
2. `AePropertyNodeSchema` recursively parses nested `PropertyGroup` children (`Effects -> Gaussian Blur -> Blurriness`) with `numKeys`, `expressionEnabled`, and optional `minValue`/`maxValue`.
3. `AeCaptureFrameParamsSchema` defaults `scale` to `0.5`, `format` to `"png"` (`z.enum(["png", "jpeg"]).default("png")` — native AE `saveFrameToPng` output in M1 with zero native encoder deps), `quality` to `80`, and rejects `scale <= 0` or `scale > 1`.
4. `AeSetPropertyParamsSchema` accepts value updates, keyframe arrays (`{ time, value, easeIn?, easeOut? }`), and expression updates (`expression: string | null`).
5. `ApprovalRequestSchema` and `ApprovalDecisionSchema` validate `"approve"`, `"approve_5m"`, `"reject"`.

Create `packages/security/tests/approval-gate.test.ts` verifying:

1. When `allowDestructive` is `false` (default), a `tier: "destructive"` RPC is rejected with `ERR_PERMISSION_DENIED`, never calls `adapter.execute`, and emits `ActionLogEntry` with `status: "blocked"` and `errorCode: "ERR_PERMISSION_DENIED"`.
2. **[Review Focus #3]** When `confirmMutations` is `true` and `approvalGate` returns `"reject"`, a `tier: "mutate"` RPC fails with `ERR_PERMISSION_DENIED`, never calls `adapter.execute`, and emits `ActionLogEntry` with `status: "blocked"`; while `tier: "read"` still executes automatically without calling `approvalGate`.
3. **[Review Focus #3]** When `confirmMutations` is `true` and `approvalGate` hangs past `approvalTimeoutMs` (e.g., `50ms`), the RPC rejects with `ERR_APPROVAL_TIMEOUT`, never executes, and emits `status: "blocked"` with `errorCode: "ERR_APPROVAL_TIMEOUT"`.
4. When `approvalGate` returns `"approve_5m"`, the current and subsequent `tier: "mutate"` calls within 5 minutes bypass `approvalGate` automatically until toggled off or expired.

- [ ] **Step 2: Run tests to verify RED**

Run: `pnpm --filter @pulse/protocol test && pnpm --filter @pulse/security test tests/approval-gate.test.ts`
Expected: FAIL because `ae.ts`, `approval.ts`, and `approvalGate` options do not exist yet.

- [ ] **Step 3: Implement `@pulse/protocol` AE/approval schemas and `PulsePanelServer` gates**

- Implement `packages/protocol/src/ae.ts`, `packages/protocol/src/approval.ts`, and re-export from `packages/protocol/src/index.ts`.
- Update `packages/security/src/transport/panel-server.ts` to evaluate `tier === "destructive" && !allowDestructive` first, then `tier === "mutate" && confirmMutations && now > approveAllUntil` via `approvalGate` raced against `approvalTimeoutMs` (clearing timer in `finally`). On rejection or timeout, emit `ActionLogEntry` with `status: "blocked"` and return `RpcErrorResponse` with exact `ERR_PERMISSION_DENIED` / `ERR_APPROVAL_TIMEOUT`.

- [ ] **Step 4: Run workspace verification**

Run: `pnpm build && pnpm typecheck && pnpm test && pnpm lint && pnpm format:check`
Expected: PASS (all existing 56 tests + new AE protocol & approval gate tests green).

- [ ] **Step 5: Commit M1 Task 1**

```bash
git add packages/protocol packages/security
git commit -m "feat(protocol,security): add AE domain schemas and Confirm Mode approval gate"
```

---

### Task 2: `@pulse/panel-ui` — Shared Dark-Studio React 19 UI Library

**Files:**

- Create: `packages/panel-ui/package.json`
- Create: `packages/panel-ui/tsconfig.json`
- Create: `packages/panel-ui/tsconfig.test.json`
- Create: `packages/panel-ui/vitest.config.ts`
- Create: `packages/panel-ui/src/styles/tokens.css`
- Create: `packages/panel-ui/src/types.ts`
- Create: `packages/panel-ui/src/components/PanelShell.tsx`
- Create: `packages/panel-ui/src/components/ActionLogView.tsx`
- Create: `packages/panel-ui/src/components/PluginCatalogView.tsx`
- Create: `packages/panel-ui/src/components/SecuritySettingsView.tsx`
- Create: `packages/panel-ui/src/index.ts`
- Test: `packages/panel-ui/tests/panel-ui.test.tsx`

**Interfaces:**

- Consumes: `@pulse/protocol` (`PulseAppId`, `ActionLogEntry`, `AeEffectInfo`, `ApprovalRequest`, `ApprovalDecision`, `HostCapabilities`).
- Produces (exported from `@pulse/panel-ui`):
  - `PulsePanelApp` (composed root component accepting `PulsePanelProps`: `app`, `connectionState`, `connectedClients`, `pairedClients`, `capabilities`, `actionLogs`, `effects`, `pendingApproval`, `confirmMutations`, `allowDestructive`, `activePairing`, callbacks `onStartPairing`, `onRevokeClient`, `onToggleConfirmMutations`, `onToggleAllowDestructive`, `onResolveApproval`, `onRescanEffects`, `onUndoAction`, `onExportLogs`, `onToggleLock`).
  - Individual components (`PanelShell`, `ActionLogView`, `PluginCatalogView`, `SecuritySettingsView`) + `tokens.css`.

- [ ] **Step 1: Scaffold `packages/panel-ui` and write failing UI component tests**

Create `packages/panel-ui/package.json` (`react`, `react-dom` peerDependencies; devDependencies: `react`, `react-dom`, `@types/react`, `@types/react-dom`, `vitest`, `jsdom`, `@testing-library/react`, `@testing-library/user-event`, `@testing-library/jest-dom`; scripts `build`, `typecheck`, `test`), `tsconfig.json` (`jsx: "react-jsx"`), `tsconfig.test.json`, and `vitest.config.ts` (`environment: "jsdom"`).

Write `packages/panel-ui/tests/panel-ui.test.tsx` testing:

1. `PulsePanelApp` renders app title (`Pulse · After Effects`), encrypted connection pill (`Connected · Encrypted` / `Locked` / `Pairing Required`), and switches cleanly between **Activity Log**, **Plugins**, and **Security** tabs.
2. `ActionLogView` displays chronological `ActionLogEntry` rows with `clientId`, `method`, `durationMs`, filters by status (`error`/`blocked`) and search text, expands error details, and invokes `onUndoAction(entry)` + `onExportLogs()`.
3. `PluginCatalogView` renders discovered effects (`displayName`, `matchName`, Built-in / 3rd-Party badge), filters by search query and 3rd-party toggle, and triggers `onRescanEffects()`.
4. `SecuritySettingsView` triggers `onStartPairing(clientId)`, renders active `pairingKey` + 6-digit `pin` + countdown, revokes an individual paired agent via `onRevokeClient("codex")`, and toggles Confirm Mode + Allow Destructive (`defaultChecked === false`).
5. **[Review Focus #3]** When `pendingApproval` is non-null, `PanelShell` shows an unmistakable approval banner with method/client/summary and **Approve**, **Approve All (5m)**, and **Reject** buttons invoking `onResolveApproval(requestId, decision)`.

- [ ] **Step 2: Run UI tests to verify RED**

Run: `pnpm install && pnpm --filter @pulse/panel-ui test`
Expected: FAIL because `packages/panel-ui/src/*` components do not exist yet.

- [ ] **Step 3: Implement `@pulse/panel-ui` dark-studio components & CSS tokens**

- `tokens.css`: Adobe Spectrum-harmonized dark studio surfaces (`--pulse-bg: #111318`, `--pulse-surface: #181B22`, `--pulse-border: #262B36`, `--pulse-text: #F2F4F8`, `--pulse-muted: #94A0B8`), Pulse brand gradient (`#9D7BFF` → `#FF7A59`), semantic status colors (`#22C55E` connected/success, `#F59E0B` pending/blocked, `#EF4444` error/revoked), compact 320px-friendly panel layout suitable for docked Adobe CEP sidebars.
- Implement `PanelShell.tsx`, `ActionLogView.tsx`, `PluginCatalogView.tsx`, `SecuritySettingsView.tsx`, and root `PulsePanelApp` in `src/index.ts`.

- [ ] **Step 4: Run UI tests, typecheck, build, lint, format**

Run: `pnpm --filter @pulse/panel-ui build && pnpm --filter @pulse/panel-ui typecheck && pnpm --filter @pulse/panel-ui test && pnpm lint && pnpm format:check`
Expected: PASS (all UI tests green, zero warnings).

- [ ] **Step 5: Commit M1 Task 2**

```bash
git add packages/panel-ui pnpm-lock.yaml
git commit -m "feat(panel-ui): build shared dark-studio React panel UI, Action Log, Plugin Browser, and Security controls"
```

---

### Task 3: `apps/pulse-ae/cep-plugin` — ExtendScript ES3 Host Bundle & `AeCepHostAdapter`

**Files:**

- Create: `apps/pulse-ae/cep-plugin/package.json`
- Create: `apps/pulse-ae/cep-plugin/tsconfig.json`
- Create: `apps/pulse-ae/cep-plugin/tsconfig.test.json`
- Create: `apps/pulse-ae/cep-plugin/host/build-host.mjs`
- Create: `apps/pulse-ae/cep-plugin/host/src/json-es3.ts`
- Create: `apps/pulse-ae/cep-plugin/host/src/introspect.ts`
- Create: `apps/pulse-ae/cep-plugin/host/src/mutate.ts`
- Create: `apps/pulse-ae/cep-plugin/host/src/vision.ts`
- Create: `apps/pulse-ae/cep-plugin/host/src/entry.ts`
- Create: `apps/pulse-ae/cep-plugin/src/ae-host-adapter.ts`
- Test: `apps/pulse-ae/cep-plugin/tests/host-es3.test.ts`

**Interfaces:**

- Consumes: `@pulse/protocol` (`HostAdapter`, `HostCapabilities`, `AE_METHODS`, AE Zod schemas, `PulseError`).
- Produces:
  - Compiled ES3 ExtendScript bundle: `apps/pulse-ae/cep-plugin/dist/cep/host/pulse-ae-host.jsx` exposing global `__pulseAeDispatch(jsonPayload: string): string`.
  - `export type EvalScriptFn = (script: string) => Promise<string>`
  - `export class AeCepHostAdapter implements HostAdapter` (`constructor(opts: { evalScript: EvalScriptFn; tempDir?: string; captureTimeoutMs?: number })`, `getCapabilities(): Promise<HostCapabilities>`, `execute<TParams, TResult>(method: string, params: TParams, ctx: ExecutionContext): Promise<TResult>`).

- [ ] **Step 1: Scaffold `apps/pulse-ae/cep-plugin` and write failing ES3 + adapter tests (Review Focus #1, #2, #4)**

Create `apps/pulse-ae/cep-plugin/package.json` (`"name": "@pulse/ae-cep-plugin"`, dependencies `@pulse/protocol`, `@pulse/security`, `@pulse/panel-ui`, `react`, `react-dom`; devDependencies `esbuild`, `vite`, `@vitejs/plugin-react`, `vitest`, `@types/react`, `@types/react-dom`; scripts `build:host`, `build`, `typecheck`, `test`).

Write `apps/pulse-ae/cep-plugin/tests/host-es3.test.ts` asserting:

1. **[Review Focus #1]** Building `host/build-host.mjs` outputs `dist/cep/host/pulse-ae-host.jsx` containing `__pulseAeDispatch` and **ZERO** forbidden ES6+ syntax outside string literals (`/\b(const|let|class)\b/`, `=>`, backtick template literals, `Symbol(`, `Promise`).
2. **[Review Focus #2]** Static check on `mutate.ts` confirms every mutating handler pairs `app.beginUndoGroup(` with `app.endUndoGroup()` inside a `finally` block; and `AeCepHostAdapter.execute` maps CEP's raw `"EvalScript error."` or invalid JSON return into `PulseError("ERR_HOST_EXECUTION")`.
3. `AeCepHostAdapter.execute` properly escapes arbitrary JSON payloads passed to `__pulseAeDispatch(...)`, validates responses against `@pulse/protocol` AE schemas (`ae.list_effects`, `ae.get_project_state`, `ae.create_comp`), and surfaces structured `__PULSE_ERR__` payloads as exact `PulseError(code, message)`.
4. **[Review Focus #4]** `AeCepHostAdapter.execute("ae.capture_frame", { scale: 0.5 })` passes a unique temp `.png` path inside `tempDir`, reads the written PNG file into base64, returns `AeCaptureFrameResult`, and **always unlinks the temp PNG file** in `finally` (both on success and when `evalScript` fails); static check on `vision.ts` confirms `comp.resolutionFactor` is restored in `finally`.

- [ ] **Step 2: Run host tests to verify RED**

Run: `pnpm install && pnpm --filter @pulse/ae-cep-plugin test`
Expected: FAIL because `build-host.mjs` and `ae-host-adapter.ts` do not exist yet.

- [ ] **Step 3: Implement ES3 host modules, `build-host.mjs`, and `AeCepHostAdapter`**

- `host/src/json-es3.ts`: Self-contained ES3-safe JSON stringify/parse wrapper (uses native `JSON` if present, otherwise safe ES3 serializer so AE ExtendScript never fails on missing `JSON`).
- `host/src/introspect.ts`: Implements `ae.health_check` (checks `app.version`, active project, scripting write-file pref), `ae.get_project_state`, `ae.list_effects` (iterates `app.effects`, classifies built-in `ADBE *` vs third-party), `ae.get_comp_detail` (1-based layers with offset/limit pagination), `ae.get_layer_properties` (recursive `PropertyGroup` tree capped by `maxDepth` default 4).
- `host/src/mutate.ts`: Every handler (`ae.create_comp`, `ae.add_layer`, `ae.apply_effect`, `ae.set_property`, `ae.undo_last`) wraps mutations in `app.beginUndoGroup("Pulse: " + method)` / `try { ... } finally { app.endUndoGroup() }`, uses `matchName` lookup with safe `displayName` fallback, and validates 1-based layer indices before mutating.
- `host/src/vision.ts`: Implements `ae.capture_frame` — resolves target comp, saves original `comp.resolutionFactor`, computes factor from `scale` (`0.5 -> [2, 2]`, `0.25 -> [4, 4]`, `1 -> [1, 1]`), calls `comp.saveFrameToPng(time, new File(outputPath))`, and ALWAYS restores `comp.resolutionFactor` inside `finally`.
- `host/src/entry.ts` + `host/build-host.mjs`: Uses `esbuild` (`format: "iife"`, `target: "es5"`, post-pass verifying zero ES6 keywords/arrows) to emit `dist/cep/host/pulse-ae-host.jsx`.
- `src/ae-host-adapter.ts`: Implements `AeCepHostAdapter` wrapping `evalScript` with timeout guard, JSON escaping (`JSON.stringify(payload)`), structured `__PULSE_ERR__` decoding, and temp PNG read + cleanup for `ae.capture_frame`.

- [ ] **Step 4: Run build, typecheck, tests, lint, format**

Run: `pnpm --filter @pulse/ae-cep-plugin build:host && pnpm --filter @pulse/ae-cep-plugin test && pnpm --filter @pulse/ae-cep-plugin typecheck && pnpm lint && pnpm format:check`
Expected: PASS (ES3 audit green + all adapter tests green).

- [ ] **Step 5: Commit M1 Task 3**

```bash
git add apps/pulse-ae/cep-plugin pnpm-lock.yaml
git commit -m "feat(pulse-ae): add ES3 ExtendScript host bundle and AeCepHostAdapter"
```

---

### Task 4: `apps/pulse-ae/cep-plugin` — CEP 12 Manifest, Panel Runtime & React App Bundle

**Files:**

- Create: `apps/pulse-ae/cep-plugin/CSXS/manifest.xml`
- Create: `apps/pulse-ae/cep-plugin/vite.config.ts`
- Create: `apps/pulse-ae/cep-plugin/src/index.html`
- Create: `apps/pulse-ae/cep-plugin/src/panel-runtime.ts`
- Create: `apps/pulse-ae/cep-plugin/src/App.tsx`
- Create: `apps/pulse-ae/cep-plugin/src/main.tsx`
- Test: `apps/pulse-ae/cep-plugin/tests/panel-runtime.test.ts`

**Interfaces:**

- Consumes: `@pulse/panel-ui` (`PulsePanelApp`), `@pulse/security` (`PulsePanelServer`, `WindowsDpapiSecretStore`, `MemorySecretStore`, `createPairingBundle`, `DEFAULT_PORTS`), Task 3 (`AeCepHostAdapter`).
- Produces:
  - `export class AePanelRuntime` (`start()`, `stop()`, `startPairing(clientId)`, `revokeClient(clientId)`, `rescanEffects()`, `resolveApproval(requestId, decision)`, `setConfirmMutations(enabled)`, `setAllowDestructive(enabled)`, `getSnapshot()`, `subscribe(listener)`).
  - Package library entrypoint (`src/index.ts` → `dist/lib/index.js` + `.d.ts` exported from `apps/pulse-ae/cep-plugin/package.json`) re-exporting `AePanelRuntime` and `AeCepHostAdapter` so `apps/pulse-ae/mcp-server` can import them as a `workspace:*` `devDependency` in Task 6 E2E contract tests.
  - Deployable CEP 12 bundle at `apps/pulse-ae/cep-plugin/dist/cep/` (`CSXS/manifest.xml`, `index.html`, JS/CSS assets, `host/pulse-ae-host.jsx`).

- [ ] **Step 1: Write failing runtime tests**

Write `apps/pulse-ae/cep-plugin/tests/panel-runtime.test.ts` verifying:

1. `AePanelRuntime.start()` starts `PulsePanelServer` on `127.0.0.1`, writes discovery file, triggers initial `ae.list_effects` scan into state snapshot, and reflects `connectionState: "listening"`.
2. `startPairing("claude-code")` creates a 5-min TTL encrypted `PairingBundle`, persists the secret into `SecretStore`, exposes `{ pin, pairingKey, expiresAt }` in state snapshot, and updates `pairedClients`.
3. When Confirm Mode is toggled on and an incoming mutate RPC arrives, `pendingApproval` populates in snapshot; calling `resolveApproval(requestId, "approve")` unblocks the RPC and clears `pendingApproval`; calling `resolveApproval(requestId, "reject")` blocks it and records a `status: "blocked"` `ActionLogEntry`.
4. `stop()` cleanly closes the server and rejects any pending approval so shutdown never hangs.

- [ ] **Step 2: Run runtime tests to verify RED**

Run: `pnpm --filter @pulse/ae-cep-plugin test tests/panel-runtime.test.ts`
Expected: FAIL because `panel-runtime.ts` does not exist yet.

- [ ] **Step 3: Implement `AePanelRuntime`, `App.tsx`, `CSXS/manifest.xml`, and `vite.config.ts`**

- `CSXS/manifest.xml`: Extension ID `com.pulse.ae.panel`, Host `AEFT` `[24.0,99.9]`, CEP 12 (`RequiredRuntime CSXS 12.0`), `<CEFCommandLine><Parameter>--enable-nodejs</Parameter><Parameter>--mixed-context</Parameter></CEFCommandLine>`, `MainPath: ./index.html`, `ScriptPath: ./host/pulse-ae-host.jsx`.
- `src/panel-runtime.ts`: Pure Node/TS controller managing `PulsePanelServer`, `SecretStore`, `AeCepHostAdapter`, bounded action log buffer (last 500 entries), pending approval deferred promise, and subscriber notifications.
- `src/App.tsx` + `src/main.tsx`: Connects React 19 `useSyncExternalStore` to `AePanelRuntime` and renders `<PulsePanelApp ... />` (with graceful preview fallback when opened in a regular browser outside CEP).
- `vite.config.ts`: Outputs relative-path assets into `dist/cep/` and copies `CSXS/manifest.xml` cleanly alongside `host/pulse-ae-host.jsx`.

- [ ] **Step 4: Run full CEP plugin build, typecheck, tests, lint, format**

Run: `pnpm --filter @pulse/ae-cep-plugin build && pnpm --filter @pulse/ae-cep-plugin typecheck && pnpm --filter @pulse/ae-cep-plugin test && pnpm lint && pnpm format:check`
Expected: PASS and `apps/pulse-ae/cep-plugin/dist/cep/CSXS/manifest.xml`, `index.html`, and `host/pulse-ae-host.jsx` all exist.

- [ ] **Step 5: Commit M1 Task 4**

```bash
git add apps/pulse-ae/cep-plugin
git commit -m "feat(pulse-ae): wire CEP 12 manifest, React panel runtime, and Vite bundle"
```

---

### Task 5: `apps/pulse-ae/mcp-server` — `@pulse/ae-mcp` Dedicated After Effects MCP Server

**Files:**

- Create: `apps/pulse-ae/mcp-server/package.json`
- Create: `apps/pulse-ae/mcp-server/tsconfig.json`
- Create: `apps/pulse-ae/mcp-server/tsconfig.test.json`
- Create: `apps/pulse-ae/mcp-server/src/tools.ts`
- Create: `apps/pulse-ae/mcp-server/src/index.ts`
- Create: `apps/pulse-ae/mcp-server/src/cli.ts`
- Test: `apps/pulse-ae/mcp-server/tests/ae-mcp-tools.test.ts`

**Interfaces:**

- Consumes: `@modelcontextprotocol/sdk`, `@pulse/protocol` (`AE_METHODS`, AE Zod schemas, `PulseError`), `@pulse/security` (`PulseAgentClient`, `WindowsDpapiSecretStore`, `SecretStore`).
- Produces (exported from `@pulse/ae-mcp`):
  - `export function createAeMcpServer(opts: { client: AeRpcInvoker }): McpServer` registering all 11 tools: `ae_health_check`, `ae_get_project_state`, `ae_list_effects`, `ae_get_comp_detail`, `ae_get_layer_properties`, `ae_create_comp`, `ae_add_layer`, `ae_apply_effect`, `ae_set_property`, `ae_undo_last`, `ae_capture_frame`.
  - Executable CLI binary `pulse-ae-mcp` (`dist/cli.js`) running MCP over `StdioServerTransport` with `--client-id` / `PULSE_CLIENT_ID` (validated by `ClientIdSchema`) and stderr-only diagnostics.

- [ ] **Step 1: Scaffold `apps/pulse-ae/mcp-server` and write failing MCP tool tests (Review Focus #5)**

Create `apps/pulse-ae/mcp-server/package.json` (`"name": "@pulse/ae-mcp"`, `"type": "module"`, `"bin": { "pulse-ae-mcp": "./dist/cli.js" }`, dependencies: `@modelcontextprotocol/sdk`, `@pulse/protocol: "workspace:*"`, `@pulse/security: "workspace:*"`, `zod`).

Write `apps/pulse-ae/mcp-server/tests/ae-mcp-tools.test.ts` using `@modelcontextprotocol/sdk`'s `InMemoryTransport` + `Client`:

1. `listTools()` returns all 11 AE tools with valid JSON schemas.
2. Calling `ae_list_effects` invokes `ae.list_effects` with `tier: "read"` and returns structured JSON text content.
3. Calling `ae_create_comp` / `ae_apply_effect` / `ae_set_property` invokes the corresponding `ae.*` method with `tier: "mutate"`.
4. Calling `ae_capture_frame` returns BOTH a native MCP `image` content block (`{ type: "image", data: <base64>, mimeType: "image/png" }`) AND a concise text metadata block (`compName`, `time`, `width`, `height`).
5. When the underlying client throws `PulseError("ERR_HOST_UNREACHABLE")` or `PulseError("ERR_AUTH_REVOKED")`, the tool returns `isError: true` with a clear, actionable message (e.g., open After Effects → `Window > Extensions > Pulse` or re-pair).
6. **[Review Focus #5]** Static check confirms zero `console.log` / `process.stdout.write` calls exist anywhere in `apps/pulse-ae/mcp-server/src/`.

- [ ] **Step 2: Run MCP server tests to verify RED**

Run: `pnpm install && pnpm --filter @pulse/ae-mcp test`
Expected: FAIL because `src/index.ts` and `src/tools.ts` do not exist yet.

- [ ] **Step 3: Implement `tools.ts`, `index.ts`, and `cli.ts`**

- Register all 11 tools with Zod input schemas from `@pulse/protocol`, mapping `tier: "read"` vs `tier: "mutate"` explicitly.
- Auto-connect `PulseAgentClient` lazily on first tool call and reconnect gracefully if the panel was restarted between calls.
- In `cli.ts`, parse `--client-id` (fallback `process.env.PULSE_CLIENT_ID ?? "mcp-client"`), validate with `ClientIdSchema`, connect `StdioServerTransport`, and write startup/shutdown errors solely to `process.stderr`.

- [ ] **Step 4: Run build, typecheck, tests, lint, format**

Run: `pnpm --filter @pulse/ae-mcp build && pnpm --filter @pulse/ae-mcp typecheck && pnpm --filter @pulse/ae-mcp test && pnpm lint && pnpm format:check`
Expected: PASS (all MCP tool tests green).

- [ ] **Step 5: Commit M1 Task 5**

```bash
git add apps/pulse-ae/mcp-server pnpm-lock.yaml
git commit -m "feat(pulse-ae): implement @pulse/ae-mcp server with 11 AE and vision tools"
```

---

### Task 6: Full M1 End-to-End Contract Suite & Windows 11 AE 2025 Smoke Harness

**Files:**

- Create: `apps/pulse-ae/mcp-server/tests/m1-e2e-contract.test.ts`
- Create: `apps/pulse-ae/scripts/dev-deploy-win.ps1`
- Create: `docs/guides/ae-2025-smoke-checklist.md`

**Interfaces:**

- Consumes: `@pulse/ae-mcp` (`createAeMcpServer`), `@pulse/ae-cep-plugin` (`AePanelRuntime`, `AeCepHostAdapter`), `@pulse/security` (`PulseAgentClient`, `MemorySecretStore`, `redeemPairingBundle`), `@pulse/protocol`.
- Produces: End-to-end automated verification proving the entire M1 vertical slice (MCP Client ↔ `@pulse/ae-mcp` ↔ Encrypted WS Loopback ↔ `AePanelRuntime` ↔ `AeCepHostAdapter` ↔ Mock AE Host) plus a ready-to-run Windows 11 AE 2025 deployment & manual smoke test checklist.

- [ ] **Step 1: Write `m1-e2e-contract.test.ts` covering the full M1 user journey**

Test end-to-end (with real `PulsePanelServer` + real `PulseAgentClient` + real AES-256-GCM/HMAC + real `AePanelRuntime` + real `AeCepHostAdapter` backed by a simulated AE host + real MCP `Client` over `InMemoryTransport`):

1. Pair `claude-code` via `runtime.startPairing("claude-code")` + `redeemPairingBundle`.
2. MCP client calls `ae_list_effects` → receives built-in + third-party Sapphire effect list.
3. MCP client calls `ae_create_comp` → `ae_add_layer` → `ae_apply_effect` → `ae_set_property` → `ae_capture_frame` → receives valid MCP `image` content block with base64 PNG bytes AND temp file is already cleaned up on disk.
4. Inspect `runtime.getSnapshot().actionLogs` → contains chronological `running` → `success` entries for every call with `clientId: "claude-code"`.
5. **[Review Focus #3]** Enable Confirm Mode (`runtime.setConfirmMutations(true)`), invoke `ae_apply_effect` from MCP client, observe `pendingApproval` appear on `runtime`, click reject (`runtime.resolveApproval(id, "reject")`), assert MCP tool returns `isError: true` mentioning `ERR_PERMISSION_DENIED` and `actionLogs` records `status: "blocked"`.

- [ ] **Step 2: Create `apps/pulse-ae/scripts/dev-deploy-win.ps1` and `docs/guides/ae-2025-smoke-checklist.md`**

- `dev-deploy-win.ps1`: Dev-only helper script (explicitly non-global for skills; touches ONLY `%APPDATA%\Adobe\CEP\extensions\com.pulse.ae` and optional `-EnableDebugMode` for `HKCU:\Software\Adobe\CSXS.11` & `CSXS.12` `PlayerDebugMode=1`) to deploy the built `dist/cep/` bundle for testing inside After Effects 2025 on Windows 11.
- `docs/guides/ae-2025-smoke-checklist.md`: Concrete 6-step smoke checklist for verifying live After Effects 2025 on Windows 11 (open panel, pair, rescan real installed plugins, create animated comp, capture live frame, test single Ctrl+Z atomic Undo).

- [ ] **Step 3: Run full workspace verification**

Run: `pnpm lint && pnpm format:check && pnpm typecheck && pnpm build && pnpm turbo run test --force`
Expected: 100% pass across all 5 packages/apps (`@pulse/protocol`, `@pulse/security`, `@pulse/panel-ui`, `@pulse/ae-cep-plugin`, `@pulse/ae-mcp`) with zero warnings and zero leaked handles.

- [ ] **Step 4: Commit M1 Task 6**

```bash
git add apps/pulse-ae docs/guides/ae-2025-smoke-checklist.md
git commit -m "test(pulse-ae): add M1 end-to-end contract suite and Win11 AE 2025 smoke harness"
```

---

## M1 Definition of Done

- `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm build`, and `pnpm turbo run test --force` all pass cleanly locally and in GitHub Actions CI (`windows-latest` + `ubuntu-latest`).
- All 5 Review Focus failure modes have explicit passing automated tests.
- Built CEP 12 extension (`apps/pulse-ae/cep-plugin/dist/cep/`) deploys cleanly onto Windows 11 After Effects 2025 and passes `docs/guides/ae-2025-smoke-checklist.md`.
- Ready to author and execute **M2 Plan** (`@pulse/media-engine` + `apps/pulse-premiere`).
