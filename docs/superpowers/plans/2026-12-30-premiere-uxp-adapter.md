# Premiere Pro 2025+ UXP Host Adapter Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver Issue #7 — a parallel Adobe Premiere Pro `25.6+` UXP runtime (`PremiereUxpHostAdapter`, `PulseUxpBridge` local sidecar bridge, UXP v5 Dark Studio panel bundle, Phase 0 API Parity Audit, and `@pulse/cli` `--runtime cep|uxp` / `pulse uxp-bridge` / `pulse doctor` support) while keeping CEP 12 untouched and default.

**Architecture:** `apps/pulse-premiere/uxp-plugin` (`@pulse/premiere-uxp-plugin`) isolates all Premiere Pro `25.6+` DOM calls behind an injectable `PremiereUxpApi` facade wrapped by `PremiereUxpHostAdapter` (reporting `adapterKind: "uxp"` and `supportsAtomicUndoGroup: true` via `project.lockedAccess` + `project.executeTransaction`). Because UXP plugins cannot bind Node.js server sockets or spawn DPAPI/Keychain/FFmpeg subprocesses, `PulseUxpBridge` runs as a local Node.js sidecar reusing `PulsePanelServer` (port `19421`, DPAPI/Keychain, HKDF-SHA256, Approval Gate, Action Log, `vision-handoff`, and `scanLocalPremiereAssets`), and accepts a single HMAC-SHA256 authenticated loopback WebSocket connection from the UXP panel on `127.0.0.1:19423`.

**Tech Stack:** TypeScript 5.9 (strict, ESM, NodeNext), Zod 3.24, `ws`, `esbuild`, Vitest 3.2, Turbo, pnpm workspace (11 packages).

**Spec:** `docs/superpowers/specs/2026-12-30-premiere-uxp-adapter-design.md`

## Global Constraints

- Zero `z.tuple(...)` in any Zod schema in `@pulse/protocol` or MCP tool schemas (Antigravity/Gemini MCP `prefixItems` compatibility).
- Zero `node-gyp` native addons anywhere in the workspace.
- Zero `console.log` or `process.stdout.write` in MCP server `src/` or non-CLI library code; never log raw pairing secrets, bridge secrets, DPAPI bytes, Keychain values, or session keys.
- Every loopback WebSocket listener binds strictly to `127.0.0.1`, verifies loopback `remoteAddress`, rejects unexpected browser `Origin` headers, and authenticates before accepting RPC frames.
- No silent stubs: unsupported Premiere Pro `25.6` UXP methods must throw `PulseError("ERR_UNSUPPORTED", ...)` explaining the API gap and CEP 12 fallback.
- CEP 12 (`apps/pulse-premiere/cep-plugin`) remains untouched in behavior and stays the default runtime (`--runtime cep`).
- Never write skills to global agent directories (`~/.claude`, `~/.gemini`, `~/.codex`, `~/.agents`).
- Every new file passes `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, and `pnpm test` across Windows 11, macOS, and Ubuntu.

## Review Focus

- **Cross-origin / unauthenticated UXP bridge hijack:** A local webpage or unauthenticated process attempting to connect to `ws://127.0.0.1:19423` with an `Origin` header or invalid HMAC must be rejected immediately without executing RPCs or leaking panel state (pinned in Task 3 integration tests).
- **Atomic transaction rollback & destructive-tier indirection in `premiere.batch_execute`:** A `$steps[i].*` reference targeting `step.params.action` or `__proto__` / `constructor` / `prototype`, or a mid-batch step failure inside `project.executeTransaction`, must fail closed without partial commit or prototype pollution (pinned in Task 2 adapter tests).
- **Symlink / permission tampering on `uxp-bridge-session.json`:** Writing or reading the bridge session file must enforce `0o600` on POSIX, reject symlinked session files, and remove the file + zero `bridgeSecret.fill(0)` on shutdown (pinned in Task 3 tests).
- **UXP panel sandbox isolation (`panel.js` bundle):** The esbuild UXP panel bundle must contain zero `node:*` runtime imports so Premiere Pro `25.6+` UXP V8 sandbox loads it without missing-module crashes (pinned in Task 3 build & test checks).
- **Healthy CEP 12 host on Premiere `25.0.0.61`:** `pulse doctor` must report Premiere `< 25.6.0` / missing UDT as informational warnings (`warn`, never `fail`) so CEP 12 users keep `report.ok === true` and exit code `0` (pinned in Task 4 CLI tests).

---

### Task 1: Phase 0 API Parity Audit Doc + `@pulse/protocol` UXP Runtime & Bridge Schemas

**Files:**

- Create: `docs/architecture/premiere-uxp-parity-audit.md`
- Create: `packages/protocol/src/uxp-bridge.ts`
- Modify: `packages/protocol/src/index.ts`
- Test: `packages/protocol/tests/uxp-bridge.test.ts`

**Interfaces:**

- Consumes: `HostCapabilitiesSchema`, `ActionLogEntrySchema`, `ApprovalRequestSchema`, `ApprovalDecisionSchema`, `PermissionTierSchema`, `PulseErrorCodeSchema`, `ExecutionContext` from `packages/protocol/src/{host-adapter,action-log,approval,rpc,errors}.ts`.
- Produces (exported from `@pulse/protocol`):
  - `PremiereRuntimeSchema = z.enum(["cep", "uxp"])` and `type PremiereRuntime`
  - `UXP_BRIDGE_PROTOCOL_VERSION = 1 as const`
  - `UxpPanelStateSnapshotSchema` / `type UxpPanelStateSnapshot`
  - `UxpPanelCommandSchema` / `type UxpPanelCommand`
  - `UxpBridgeMessageSchema` / `type UxpBridgeMessage` (discriminated union on `type`: `uxp_hello`, `uxp_challenge`, `uxp_auth`, `uxp_ready`, `uxp_rpc_request`, `uxp_rpc_response`, `uxp_event`, `uxp_panel_state`, `uxp_panel_command`, `uxp_error`)

- [ ] **Step 1: Write Phase 0 API Parity Audit document (`docs/architecture/premiere-uxp-parity-audit.md`)**
      Document all 23 `PREMIERE_METHODS` from `packages/protocol/src/premiere.ts` in a structured table mapping each method to:
  - Status (`supported` = 14, `partial` = 6, `unsupported` = 3)
  - Premiere Pro `25.6+` UXP API surface (`ppro.Project`, `Sequence`, `SequenceEditor`, `Markers`, `ComponentChain`, `ComponentParam`, `VideoFilterFactory`, `TransitionFactory`, `TickTime`, `EncoderManager`, `Exporter`)
  - Atomic transaction behavior (`project.lockedAccess` + `project.executeTransaction`)
  - Fallback / error behavior (`ERR_UNSUPPORTED` message referencing `--runtime cep`)
  - Host prerequisites (`Premiere Pro >= 25.6.0`, `UXP Developer Tool >= 2.2.1`) and UDT live smoke-test checklist.

- [ ] **Step 2: Write failing protocol schema tests (`packages/protocol/tests/uxp-bridge.test.ts`)**
      Test:
  1. `PremiereRuntimeSchema` accepts `"cep"` and `"uxp"`, rejects `"es3"` / `""`.
  2. Every variant of `UxpBridgeMessageSchema` parses valid payloads and rejects unknown extra keys (`.strict()`).
  3. `uxp_rpc_request` requires non-empty `id`, `method`, and valid `ctx` (`requestId`, `clientId`, `tier`).
  4. `uxp_panel_command` validates all panel control actions (`start_pairing`, `cancel_pairing`, `revoke_client`, `resolve_approval`, `set_confirm_mutations`, `set_allow_destructive`, `approve_all_window`, `clear_logs`, `scan_assets`).
  5. Recursive inspection confirms zero `ZodTuple` instances in `PremiereRuntimeSchema`, `UxpBridgeMessageSchema`, `UxpPanelStateSnapshotSchema`, and `UxpPanelCommandSchema`.

- [ ] **Step 3: Run test to verify failure**
      Run: `pnpm --filter @pulse/protocol test`
      Expected: FAIL because `uxp-bridge.ts` does not exist yet.

- [ ] **Step 4: Implement `packages/protocol/src/uxp-bridge.ts` and export from `packages/protocol/src/index.ts`**
      Define all schemas strictly (`z.object(...).strict()`), tuple-free, with `UXP_BRIDGE_PROTOCOL_VERSION = 1`.

- [ ] **Step 5: Verify protocol package build, typecheck, lint, and tests**
      Run: `pnpm --filter @pulse/protocol build && pnpm --filter @pulse/protocol typecheck && pnpm --filter @pulse/protocol test`
      Expected: PASS (0 errors).

- [ ] **Step 6: Commit Task 1**
  ```bash
  git add docs/architecture/premiere-uxp-parity-audit.md packages/protocol/src/uxp-bridge.ts packages/protocol/src/index.ts packages/protocol/tests/uxp-bridge.test.ts
  git commit -m "feat(protocol): add Premiere UXP parity audit and bridge schemas"
  ```

---

### Task 2: `@pulse/premiere-uxp-plugin` Core Package — `manifest.json` v5, `PremiereUxpApi` Facade & `PremiereUxpHostAdapter`

**Files:**

- Create: `apps/pulse-premiere/uxp-plugin/package.json`
- Create: `apps/pulse-premiere/uxp-plugin/tsconfig.json`
- Create: `apps/pulse-premiere/uxp-plugin/tsconfig.test.json`
- Create: `apps/pulse-premiere/uxp-plugin/vitest.config.ts`
- Create: `apps/pulse-premiere/uxp-plugin/uxp-bundle/manifest.json`
- Create: `apps/pulse-premiere/uxp-plugin/src/premiere-uxp-api.ts`
- Create: `apps/pulse-premiere/uxp-plugin/src/batch-resolver.ts`
- Create: `apps/pulse-premiere/uxp-plugin/src/premiere-uxp-host-adapter.ts`
- Create: `apps/pulse-premiere/uxp-plugin/src/index.ts`
- Test: `apps/pulse-premiere/uxp-plugin/tests/manifest.test.ts`
- Test: `apps/pulse-premiere/uxp-plugin/tests/premiere-uxp-host-adapter.test.ts`

**Interfaces:**

- Consumes: `HostAdapter`, `HostCapabilities`, `ExecutionContext`, `PREMIERE_METHODS`, all `Premiere*ParamsSchema` / `Premiere*ResultSchema`, `PulseError` from `@pulse/protocol`.
- Produces (exported from `@pulse/premiere-uxp-plugin`):
  - `PremiereUxpApi` interface + sub-interfaces (`UxpProject`, `UxpSequence`, `UxpTrack`, `UxpTrackItem`, `UxpProjectItem`, `UxpMarker`, `UxpComponent`, `UxpComponentParam`, `UxpCompoundAction`, `UxpSequenceEditor`) and `loadPremiereUxpApi(): PremiereUxpApi`
  - `resolveBatchStepParams(params: unknown, completedSteps: Array<{ id?: string; result: unknown }>): unknown` (blocking `__proto__`, `prototype`, `constructor`, and `$...` indirection on `action`)
  - `PremiereUxpHostAdapter` implementing `HostAdapter` with `new PremiereUxpHostAdapter({ api, hostVersion?, tempDir? })`

- [ ] **Step 1: Scaffold `@pulse/premiere-uxp-plugin` config and `uxp-bundle/manifest.json`**
  - `package.json`: `"name": "@pulse/premiere-uxp-plugin"`, `"version": "1.2.0"`, `"license": "MIT"`, `"private": true`, `"type": "module"`, dependencies `@pulse/protocol: workspace:*`, `@pulse/security: workspace:*`, `@pulse/premiere-cep-plugin: workspace:*`, `ws`, `zod`; devDependencies `@types/node`, `@types/ws`, `esbuild`, `typescript`, `vitest`.
  - `uxp-bundle/manifest.json`: `manifestVersion: 5`, `id: "com.pulse.premiere.uxp"`, `name: "Pulse — Premiere Pro (UXP)"`, `version: "1.2.0"`, `main: "index.html"`, `host: { app: "premierepro", minVersion: "25.6.0" }`, panel entrypoint `mainPanel`, `requiredPermissions`: `{ localFileSystem: "request", network: { domains: ["ws://127.0.0.1", "http://127.0.0.1"] } }`.
  - Run `pnpm install --offline` (or `pnpm install --frozen-lockfile=false`) so pnpm workspace links the new 11th package cleanly.

- [ ] **Step 2: Write failing tests (`tests/manifest.test.ts` and `tests/premiere-uxp-host-adapter.test.ts`)**
      Test:
  1. `manifest.json` structure: `manifestVersion === 5`, `host.app === "premierepro"`, `minVersion === "25.6.0"`, loopback-only `network.domains` (no `"all"` wildcard or external hosts), panel entrypoint present.
  2. `getCapabilities()` returns `app: "premiere"`, `adapterKind: "uxp"`, `supportsAtomicUndoGroup: true`, `supportsSequenceSnapshot: true`, dynamically reflects `canEnumerateInstalledEffects` and `canCaptureFrame` from `PremiereUxpApi`.
  3. All 14 supported methods work end-to-end against a deterministic in-memory mock `PremiereUxpApi` and match their `@pulse/protocol` result schemas.
  4. All 6 partial methods work when optional UXP factories/exporters exist and throw `PulseError("ERR_UNSUPPORTED", ...)` when absent on the mock host.
  5. All 3 unsupported methods (`place_mogrt`, `create_caption_track`, `capture_clip` without direct H.264 preset exporter) throw `PulseError("ERR_UNSUPPORTED", ...)` mentioning CEP 12 fallback (`--runtime cep`).
  6. Atomic undo transaction: `premiere.batch_execute` executes all mutating steps inside **exactly 1** `project.lockedAccess` + `project.executeTransaction` call; if step 2 fails, the transaction rolls back (zero partial state committed) and returns structured failure.
  7. `$steps[0].*` and `$<id>.<path>` chaining resolves cleanly; `__proto__` / `prototype` / `constructor` segments fail with `ERR_INVALID_PARAMS`; `$...` indirection on `step.params.action` is rejected with `ERR_INVALID_PARAMS`; NUL bytes in any string param are rejected with `ERR_INVALID_PARAMS`.

- [ ] **Step 3: Run tests to verify failure**
      Run: `pnpm --filter @pulse/premiere-uxp-plugin test`
      Expected: FAIL because implementation files are not written yet.

- [ ] **Step 4: Implement `premiere-uxp-api.ts`, `batch-resolver.ts`, `premiere-uxp-host-adapter.ts`, and initial `index.ts`**
      Keep every method schema-validated with `@pulse/protocol`, wrap mutations in `project.lockedAccess` + `project.executeTransaction`, never swallow host errors, and ensure clean TypeScript strict types with `noUncheckedIndexedAccess`.

- [ ] **Step 5: Run build, typecheck, and tests for `@pulse/premiere-uxp-plugin`**
      Run: `pnpm --filter @pulse/premiere-uxp-plugin build && pnpm --filter @pulse/premiere-uxp-plugin typecheck && pnpm --filter @pulse/premiere-uxp-plugin test`
      Expected: PASS.

- [ ] **Step 6: Commit Task 2**
  ```bash
  git add pnpm-lock.yaml apps/pulse-premiere/uxp-plugin
  git commit -m "feat(premiere-uxp): implement PremiereUxpHostAdapter and manifest v5"
  ```

---

### Task 3: `PulseUxpBridge` Local Sidecar Bridge + UXP Panel Client & Dark Studio Bundle

**Files:**

- Create: `apps/pulse-premiere/uxp-plugin/src/uxp-crypto.ts`
- Create: `apps/pulse-premiere/uxp-plugin/src/uxp-bridge-session.ts`
- Create: `apps/pulse-premiere/uxp-plugin/src/uxp-bridge-server.ts`
- Create: `apps/pulse-premiere/uxp-plugin/src/uxp-panel-client.ts`
- Create: `apps/pulse-premiere/uxp-plugin/src/panel-entry.ts`
- Create: `apps/pulse-premiere/uxp-plugin/uxp-bundle/index.html`
- Create: `apps/pulse-premiere/uxp-plugin/uxp-bundle/panel.css`
- Create: `apps/pulse-premiere/uxp-plugin/scripts/build-uxp-bundle.mjs`
- Modify: `apps/pulse-premiere/uxp-plugin/package.json` (wire `build:uxp` into `build`)
- Modify: `apps/pulse-premiere/uxp-plugin/src/index.ts` (export bridge, session, crypto, and panel client APIs)
- Test: `apps/pulse-premiere/uxp-plugin/tests/uxp-bridge-integration.test.ts`

**Interfaces:**

- Consumes:
  - `PulsePanelServer`, `PulseAgentClient`, `SecretStore`, `createPairingBundle`, `writeVisionHandoffFile`, `getDefaultVisionHandoffDir`, `DEFAULT_PORTS` from `@pulse/security`
  - `resolvePremiereMethodTier`, `scanLocalPremiereAssets`, `type LocalAssetScanOptions` from `@pulse/premiere-cep-plugin`
  - `UxpBridgeMessageSchema`, `UXP_BRIDGE_PROTOCOL_VERSION`, `PULSE_EVENTS`, `PREMIERE_METHODS`, `PulseError` from `@pulse/protocol`
  - `PremiereUxpHostAdapter` from Task 2
- Produces (exported from `@pulse/premiere-uxp-plugin`):
  - `DEFAULT_UXP_BRIDGE_PORT = 19423`
  - `UxpBridgeSessionSchema`, `writeUxpBridgeSession`, `readUxpBridgeSession`, `removeUxpBridgeSession`
  - `PulseUxpBridge`, `type PulseUxpBridgeOptions`, `type PulseUxpBridgeStatus`
  - `UxpPanelClient`, `type UxpPanelClientOptions`
  - Built UXP bundle at `apps/pulse-premiere/uxp-plugin/dist/uxp-bundle/` (`manifest.json`, `index.html`, `panel.css`, `panel.js` with zero `node:*` imports)

- [ ] **Step 1: Write failing integration & security tests (`tests/uxp-bridge-integration.test.ts`)**
      Test:
  1. Pure-JS/WebCrypto `uxp-crypto` HMAC-SHA256 matches Node `node:crypto` HMAC-SHA256 and constant-time verifies tags (rejects length mismatch or single-bit flip).
  2. `uxp-bridge-session.ts` writes `0o600` (on POSIX), reads back valid session, rejects symlinked session files on write/read, and removes session file cleanly on `stop()`.
  3. Full loopback chain: `PulseAgentClient` → `PulsePanelServer` (HKDF-SHA256) → `PulseUxpBridge` → HMAC-authenticated `UxpPanelClient` → `PremiereUxpHostAdapter`:
     - Executes `premiere.health_check`, `premiere.get_project_state`, `premiere.batch_execute` (atomic undo verified!).
     - Merges local `.mogrt` filesystem scan from `scanLocalPremiereAssets` with UXP `VideoFilterFactory`/`TransitionFactory` on `premiere.list_installed_assets`.
     - Routes `premiere.capture_frame` (`transferMode: "file"`) through `writeVisionHandoffFile` with valid `sha256` and no inline `base64`.
     - Relays `live_context_changed` events from `UxpPanelClient` to `PulseAgentClient.onNotification` (`PULSE_EVENTS.LIVE_CONTEXT_CHANGED`).
     - Supports panel UI approval commands (`confirmMutations: true` → `uxp_panel_state` carries `pendingApproval` → `resolve_approval` approves or denies RPC).
     - Enforces security boundaries: rejects connections with non-empty browser `Origin` header, rejects invalid HMAC in `uxp_auth`, returns `ERR_HOST_UNREACHABLE` when UXP panel disconnects, zeroes `bridgeSecret` and removes session file on `bridge.stop()`.
  4. Bundle isolation check: built `dist/uxp-bundle/panel.js` exists, contains no `require("node:` or `from "node:` imports, and `dist/uxp-bundle/manifest.json` is present.

- [ ] **Step 2: Run test to verify failure**
      Run: `pnpm --filter @pulse/premiere-uxp-plugin test`
      Expected: FAIL because bridge and panel client modules do not exist yet.

- [ ] **Step 3: Implement `uxp-crypto.ts`, `uxp-bridge-session.ts`, `uxp-bridge-server.ts`, `uxp-panel-client.ts`**
  - `uxp-crypto.ts`: zero `node:*` imports; pure-JS SHA-256 + HMAC-SHA256 + constant-time byte comparison + base64url helpers usable identically in UXP V8 sandbox and Node.js.
  - `uxp-bridge-server.ts`: binds strictly to `127.0.0.1`, verifies `isLoopbackRemoteAddress(req.socket.remoteAddress)` and rejects `req.headers.origin`, runs mutual HMAC-SHA256 challenge-response with 10s handshake timeout, keeps single active UXP panel socket (closing superseded socket with `4009`), wraps `PulsePanelServer` on `port ?? DEFAULT_PORTS.premiere` (19421), enforces `resolvePremiereMethodTier`, handles `uxp_panel_command` (pairing, revoke, approval, policy toggles, log clear), broadcasts `uxp_panel_state` snapshots, and scrubs secret + deletes session file on `stop()`.
  - `uxp-panel-client.ts`: standard `WebSocket` (injectable factory for Node tests + native `globalThis.WebSocket` in UXP), mutual HMAC auth, RPC execution through `PremiereUxpHostAdapter`, adaptive live-context polling (`1500ms -> 3000ms -> 5000ms`, paused when hidden), and UI command helpers.

- [ ] **Step 4: Implement UXP Dark Studio panel UI (`uxp-bundle/index.html`, `uxp-bundle/panel.css`, `src/panel-entry.ts`) and `scripts/build-uxp-bundle.mjs`**
  - Dark Studio palette matching `@pulse/panel-ui` (`#0d0f12`, `#161a20`, `#22c55e`, `#ef4444`, `#f59e0b`), UXP-safe flexbox layout (no unsupported CSS grid/modern selectors), zero AI-slop copy.
  - `scripts/build-uxp-bundle.mjs` bundles `src/panel-entry.ts` with `esbuild` (`platform: "browser"`, `format: "iife"`, `external: ["premierepro", "uxp"]`) into `dist/uxp-bundle/panel.js` and copies `manifest.json`, `index.html`, `panel.css`.

- [ ] **Step 5: Run build, typecheck, and tests for `@pulse/premiere-uxp-plugin`**
      Run: `pnpm --filter @pulse/premiere-uxp-plugin build && pnpm --filter @pulse/premiere-uxp-plugin typecheck && pnpm --filter @pulse/premiere-uxp-plugin test`
      Expected: PASS.

- [ ] **Step 6: Commit Task 3**
  ```bash
  git add apps/pulse-premiere/uxp-plugin
  git commit -m "feat(premiere-uxp): add PulseUxpBridge sidecar, UXP panel client, and Dark Studio bundle"
  ```

---

### Task 4: `@pulse/cli` (`tools/installer`) — `--runtime <cep|uxp>`, `pulse uxp-bridge`, & `pulse doctor` UXP Diagnostics

**Files:**

- Create: `tools/installer/src/uxp-deploy.ts`
- Create: `tools/installer/src/commands/uxp-bridge.ts`
- Modify: `tools/installer/package.json`
- Modify: `tools/installer/src/paths.ts`
- Modify: `tools/installer/src/commands/setup.ts`
- Modify: `tools/installer/src/commands/doctor.ts`
- Modify: `tools/installer/src/cli.ts`
- Modify: `tools/installer/src/index.ts`
- Test: `tools/installer/tests/uxp-cli.test.ts`

**Interfaces:**

- Consumes:
  - `PremiereRuntimeSchema`, `type PremiereRuntime` from `@pulse/protocol`
  - `DEFAULT_UXP_BRIDGE_PORT`, `PulseUxpBridge`, `readUxpBridgeSession` from `@pulse/premiere-uxp-plugin`
  - `DEFAULT_PORTS`, `createPlatformSecretStore` from `@pulse/security`
- Produces (exported from `@pulse/cli`):
  - `UXP_BUNDLE_ID = "com.pulse.premiere.uxp"`, `MIN_PREMIERE_UXP_VERSION = "25.6.0"`
  - `deployUxpBundle`, `inspectUxpBundle`, `compareSemver`, `detectPremiereVersion`, `detectUxpDeveloperTool`
  - `runUxpBridge` + CLI subcommand `pulse uxp-bridge [--port <n>] [--bridge-port <n>] [--session-file <path>] [--json]`
  - `pulse setup --runtime <cep|uxp>` (default `"cep"`)
  - `pulse doctor` UXP readiness checks (`premiere-uxp-version`, `adobe-udt`, `premiere-uxp-bundle`) — always non-blocking (`pass` or `warn`, never `fail`) so CEP 12 setups stay healthy.

- [ ] **Step 1: Write failing CLI & UXP deploy/doctor tests (`tools/installer/tests/uxp-cli.test.ts`)**
      Test:
  1. `parseCliArgs(["setup", "--runtime", "uxp"])` parses `runtime: "uxp"`; omitting `--runtime` defaults to `runtime: "cep"`; `--runtime invalid` throws `PulseError("ERR_INVALID_PARAMS", ...)`.
  2. `parseCliArgs(["uxp-bridge", "--port", "19521", "--bridge-port", "19523", "--json"])` parses `kind: "uxp-bridge"` with exact port values; invalid port throws `ERR_INVALID_PARAMS`.
  3. `runSetup({ runtime: "uxp", apps: ["premiere"], ... })` stages `com.pulse.premiere.uxp` (`manifest.json`, `index.html`, `panel.css`, `panel.js`) to `<homeDir>/.pulse/uxp/com.pulse.premiere.uxp`, does NOT deploy Premiere CEP bundle, still configures `pulse-premiere` MCP server cleanly, and supports `--dry-run`.
  4. `runSetup({ runtime: "uxp", apps: ["premiere", "after-effects"], ... })` stages UXP for Premiere AND still deploys CEP for After Effects.
  5. `runSetup({ runtime: "cep", ... })` keeps 100% existing CEP 12 behavior untouched.
  6. `runDoctor(...)` on a Premiere `25.0.0.61` host without UDT returns `ok: true` with `warn` status (not `fail`) for UXP version / UDT checks; on Premiere `25.6.0` with UDT + staged UXP bundle, returns `pass` for UXP readiness checks.

- [ ] **Step 2: Run test to verify failure**
      Run: `pnpm --filter @pulse/cli test`
      Expected: FAIL because `uxp-deploy.ts` and `--runtime` / `uxp-bridge` options do not exist yet.

- [ ] **Step 3: Implement `uxp-deploy.ts`, `commands/uxp-bridge.ts`, and update `paths.ts`, `setup.ts`, `doctor.ts`, `cli.ts`, `index.ts`, `package.json`**
  - Keep `pnpm install --offline` / workspace lock updated after adding `@pulse/premiere-uxp-plugin: workspace:*` to `tools/installer/package.json`.
  - Keep `formatSetupResult`, `formatDoctorReport`, and `getCliHelpText` concise and clear with zero AI-slop prose.

- [ ] **Step 4: Run build, typecheck, and tests for `@pulse/cli`**
      Run: `pnpm --filter @pulse/cli build && pnpm --filter @pulse/cli typecheck && pnpm --filter @pulse/cli test`
      Expected: PASS.

- [ ] **Step 5: Commit Task 4**
  ```bash
  git add pnpm-lock.yaml tools/installer
  git commit -m "feat(cli): add --runtime uxp setup, uxp-bridge command, and UXP doctor checks"
  ```

---

## Final Whole-Branch Verification

After all 4 tasks pass per-task review and the final `pro` whole-branch review is clean:

1. Run full monorepo gates:
   - `pnpm build`
   - `pnpm typecheck`
   - `pnpm lint`
   - `pnpm format:check`
   - `pnpm test`
2. Verify CEP 12 bundles (`@pulse/premiere-cep-plugin`, `@pulse/ae-cep-plugin`) and MCP tool counts (`32` Premiere, `22` AE) remain 100% green and unchanged.
3. Follow `finishing-a-development-branch` to present merge / pre-release options (`v2.0.0-alpha.1` vs merge without tag) to the user.
