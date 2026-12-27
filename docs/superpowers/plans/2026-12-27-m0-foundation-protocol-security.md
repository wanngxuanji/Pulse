# Pulse M0 — Foundation, Protocol & Security Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stand up the dev-team monorepo scaffold (pnpm + Turborepo + CI) and deliver the fully tested `@pulse/protocol` and `@pulse/security` packages implementing one-time encrypted pairing, app-layer AES-256-GCM + HMAC-SHA256 loopback WebSocket transport, Windows DPAPI credential storage, and FIFO multi-agent concurrency.

**Architecture:** Each Adobe CEP panel will host an authenticated `127.0.0.1` WebSocket server (`PulsePanelServer`) backed by a strict FIFO execution queue and per-agent encrypted secrets stored via `SecretStore` (Windows DPAPI on Win 11, in-memory double for unit/CI tests). Ephemeral `stdio` MCP servers connect as `PulseAgentClient` instances discovered via atomic `%LOCALAPPDATA%\Pulse\endpoints.json`, exchanging Zod-validated JSON-RPC 2.0 payloads wrapped in AES-256-GCM + HMAC-SHA256 envelopes with timestamp and nonce replay protection.

**Tech Stack:** TypeScript 5.x (`strict: true`), Node.js >=20 (tested on Node 24.18), `pnpm` 11 workspaces, Turborepo, Zod, `ws`, Vitest, ESLint (flat config), Prettier, GitHub Actions CI.

**Spec:** [2026-12-27-pulse-architecture-design.md](file:///d:/Code%20Project/Pulse/docs/superpowers/specs/2026-12-27-pulse-architecture-design.md)

## Global Constraints

- Target v1 platform is Windows 11 with cross-platform OS abstractions ready for macOS.
- Node.js >=20 baseline; avoid native C++ (`node-gyp`) dependencies in core packages so installation works cleanly across Node 20–24 without Visual Studio Build Tools.
- All loopback sockets bind exclusively to `127.0.0.1` (default ports: Premiere `19421`, After Effects `19422`) and reject any upgrade carrying a browser `Origin` header.
- Pairing secrets and session keys must never be written in plaintext to repository files, logs, or error messages.
- Every RPC envelope requires `{ v: 1, clientId, timestamp, nonce, iv, ciphertext, authTag, hmac }` with 30-second max clock skew and nonce replay rejection.
- Never modify global agent directories (`~/.claude`, `~/.gemini`, `~/.codex`, `~/.agents`).
- Preserve existing `.agents/skills/` (65 active craft skills) and `docs/reference-skills/` (13 reference skills) untouched.

## Review Focus

- **Expired or wrong-PIN pairing key:** User pastes a pairing key after its 5-minute TTL or mistypes one digit of the 6-digit PIN → must fail deterministically with `ERR_PAIRING_EXPIRED` or `ERR_PAIRING_INVALID_PIN`, never returning garbage bytes or raw crypto stack traces (pinned in Task 3).
- **Replayed or clock-skewed encrypted frame:** A previously valid frame is re-sent 100ms later or arrives with a timestamp >30s outside the window → server must reject with `ERR_REPLAY_DETECTED` or `ERR_TIMESTAMP_SKEW` and never invoke the handler twice (pinned in Task 3 & Task 5).
- **Browser Cross-Site WebSocket Hijacking (`Origin` header):** A webpage attempts `new WebSocket("ws://127.0.0.1:19422")` with any `Origin` header → server must reject the HTTP upgrade with `403 Forbidden` before opening a WebSocket session (pinned in Task 4 & Task 5).
- **Per-agent mid-session revocation:** User revokes `codex` while both `claude-code` and `codex` are connected → `codex`'s socket closes immediately and subsequent calls fail with `ERR_AUTH_REVOKED`, while `claude-code` continues succeeding unaffected (pinned in Task 4 & Task 5).
- **Corrupt or stale `endpoints.json` discovery file:** Adobe crashed previously leaving truncated JSON or a dead port in `endpoints.json` → server startup atomically replaces its entry without crashing, and client surfaces typed `ERR_HOST_UNREACHABLE` rather than an unhandled `SyntaxError` or raw `ECONNREFUSED` (pinned in Task 4).

---

## File Map (M0)

```text
Pulse/
├── package.json                                 # Root scripts (lint, typecheck, test, build) & devDependencies
├── pnpm-workspace.yaml                          # Workspace globs: packages/*, apps/*/*, tools/*
├── turbo.json                                   # Task pipeline with caching
├── tsconfig.base.json                           # Shared strict TS config (ESM, NodeNext, strict)
├── eslint.config.mjs                            # Flat ESLint config for TypeScript
├── .prettierrc.json                             # Prettier config
├── .github/workflows/ci.yml                     # CI: install, lint, typecheck, test, build (windows + ubuntu)
├── README.md                                    # Project overview, architecture summary, dev setup
├── CONTRIBUTING.md                              # Branching, Conventional Commits, testing rules
├── packages/
│   ├── protocol/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── src/
│   │   │   ├── index.ts                         # Barrel exports
│   │   │   ├── errors.ts                        # PulseErrorCode enum/union + PulseError class
│   │   │   ├── rpc.ts                           # Zod schemas: RpcRequest, RpcResponse, EncryptedFrameEnvelope
│   │   │   ├── action-log.ts                    # Zod schema: ActionLogEntry, PermissionTier
│   │   │   └── host-adapter.ts                  # HostCapabilities, ExecutionContext, HostAdapter interface
│   │   └── tests/
│   │       └── protocol.test.ts
│   └── security/
│       ├── package.json
│       ├── tsconfig.json
│       ├── src/
│       │   ├── index.ts                         # Barrel exports
│       │   ├── crypto/
│       │   │   ├── pairing.ts                   # createPairingBundle, redeemPairingBundle (scrypt + AES-256-GCM)
│       │   │   ├── replay-guard.ts              # ReplayGuard (30s skew + bounded nonce cache)
│       │   │   └── frame.ts                     # encryptFrame, decryptFrame (HKDF subkeys + AES-256-GCM + HMAC-SHA256)
│       │   ├── keystore/
│       │   │   ├── types.ts                     # SecretStore interface
│       │   │   ├── memory.ts                    # MemorySecretStore (for unit/CI tests)
│       │   │   └── windows-dpapi.ts             # WindowsDpapiSecretStore (PowerShell DPAPI CurrentUser)
│       │   └── transport/
│       │       ├── discovery.ts                 # Atomic endpoints.json read/write + default port constants
│       │       ├── panel-server.ts              # PulsePanelServer (127.0.0.1 WS, Origin guard, FIFO queue, revocation)
│       │       └── agent-client.ts              # PulseAgentClient (encrypted RPC request/response + typed errors)
│       └── tests/
│           ├── crypto.test.ts
│           ├── keystore-discovery.test.ts
│           └── transport-contract.test.ts
```

---

### Task 1: Monorepo Scaffold, Tooling, Docs & CI Pipeline

**Files:**

- Create: `package.json`
- Create: `pnpm-workspace.yaml`
- Create: `turbo.json`
- Create: `tsconfig.base.json`
- Create: `eslint.config.mjs`
- Create: `.prettierrc.json`
- Create: `.github/workflows/ci.yml`
- Create: `README.md`
- Create: `CONTRIBUTING.md`

**Interfaces:**

- Consumes: Existing `.gitignore`, `docs/superpowers/specs/2026-12-27-pulse-architecture-design.md`, `docs/skills-catalog.md`
- Produces: Working workspace scripts `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` orchestrated by Turborepo, plus GitHub Actions CI running on `ubuntu-latest` and `windows-latest`.

- [ ] **Step 1: Create root workspace configuration files**

Create `pnpm-workspace.yaml` containing:

```yaml
packages:
  - "packages/*"
  - "apps/*/*"
  - "tools/*"
```

Create `package.json` (`"name": "pulse-monorepo"`, `"private": true`, `"packageManager": "pnpm@11.21.0"`, `"engines": { "node": ">=20.0.0" }`) with scripts:

- `"build": "turbo run build"`
- `"typecheck": "turbo run typecheck"`
- `"test": "turbo run test"`
- `"lint": "eslint ."`
- `"format:check": "prettier --check \"**/*.{ts,tsx,js,mjs,json,md}\" --ignore-path .gitignore"`
  And root `devDependencies`: `typescript`, `turbo`, `vitest`, `eslint`, `@eslint/js`, `typescript-eslint`, `prettier`, `@types/node`.

Create `turbo.json` configuring `build` (`dependsOn: ["^build"]`, `outputs: ["dist/**"]`), `typecheck` (`dependsOn: ["^build"]`), and `test` (`dependsOn: ["^build"]`).

Create `tsconfig.base.json` with `strict: true`, `target: "ES2022"`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `declaration: true`, `declarationMap: true`, `sourceMap: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: false`, `esModuleInterop: true`, `skipLibCheck: true`.

Create `eslint.config.mjs` (flat config ignoring `dist/`, `.agents/`, `docs/reference-skills/`, `node_modules/`) and `.prettierrc.json` (`semi: true`, `singleQuote: false`, `trailingComma: "all"`, `printWidth: 100`).

- [ ] **Step 2: Create GitHub Actions CI workflow and team docs**

Create `.github/workflows/ci.yml` triggered on `push` (`main`) and `pull_request` with matrix `os: [windows-latest, ubuntu-latest]`, Node 22, `pnpm/action-setup@v4`, running `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm typecheck`, `pnpm build`, and `pnpm test`.

Create concise `README.md` (linking the Architecture Design Doc, Master Roadmap, and Local Skills Catalog) and `CONTRIBUTING.md` (documenting Conventional Commits, branch naming, TDD workflow, and global-skill hygiene rule).

- [ ] **Step 3: Install root devDependencies and verify toolchain commands**

Run: `pnpm install && pnpm lint`
Expected: `pnpm-lock.yaml` created and `pnpm lint` exits with code 0.

- [ ] **Step 4: Commit M0 Task 1**

```bash
git add package.json pnpm-workspace.yaml pnpm-lock.yaml turbo.json tsconfig.base.json eslint.config.mjs .prettierrc.json .github/workflows/ci.yml README.md CONTRIBUTING.md
git commit -m "chore: scaffold Pulse pnpm monorepo, strict TS config, lint, and CI"
```

---

### Task 2: `@pulse/protocol` — Shared RPC, Error, Action Log & HostAdapter Contracts

**Files:**

- Create: `packages/protocol/package.json`
- Create: `packages/protocol/tsconfig.json`
- Create: `packages/protocol/src/errors.ts`
- Create: `packages/protocol/src/rpc.ts`
- Create: `packages/protocol/src/action-log.ts`
- Create: `packages/protocol/src/host-adapter.ts`
- Create: `packages/protocol/src/index.ts`
- Test: `packages/protocol/tests/protocol.test.ts`

**Interfaces:**

- Consumes: Root `tsconfig.base.json`, `zod`, `vitest`.
- Produces (exported from `@pulse/protocol`):
  - `PulseAppIdSchema`, `type PulseAppId = "premiere" | "after-effects"`
  - `PermissionTierSchema`, `type PermissionTier = "read" | "mutate" | "destructive"`
  - `PulseErrorCodeSchema`, `type PulseErrorCode`, `class PulseError extends Error` with `{ code: PulseErrorCode; details?: Record<string, unknown> }` and `toRpcError()`
  - `RpcRequestSchema`, `RpcResponseSchema`, `RpcErrorSchema`, `EncryptedFrameEnvelopeSchema` (with `v: z.literal(1)`, `clientId`, `timestamp`, `nonce`, `iv`, `ciphertext`, `authTag`, `hmac`), `TransportErrorFrameSchema` (`{ v: 1, type: "transport_error", code: PulseErrorCode, message: string }`)
  - `ActionLogEntrySchema`, `type ActionLogEntry`
  - `HostCapabilitiesSchema`, `type HostCapabilities`, `type ExecutionContext`, `interface HostAdapter`

- [ ] **Step 1: Scaffold `packages/protocol` manifest and write failing schema tests**

Create `packages/protocol/package.json` (`"name": "@pulse/protocol"`, `"type": "module"`, exports `./dist/index.js`, dependency `zod`, scripts `build`, `typecheck`, `test`) and `packages/protocol/tsconfig.json`.

Write `packages/protocol/tests/protocol.test.ts` asserting:

1. `RpcRequestSchema.parse` accepts valid JSON-RPC 2.0 `{ jsonrpc: "2.0", id: "req-1", method: "ae.list_effects", params: {}, tier: "read" }` and rejects missing `method` or invalid `tier`.
2. `EncryptedFrameEnvelopeSchema.parse` accepts `{ v: 1, clientId: "claude-code", timestamp: 1700000000000, nonce: "abc1234567890123", iv: "base64iv", ciphertext: "base64ct", authTag: "base64tag", hmac: "hexmac" }` and rejects `v: 2` or empty `clientId`.
3. `ActionLogEntrySchema.parse` accepts valid running/success/error entries (including optional `undoToken` and `errorCode`) and rejects negative `durationMs`.
4. `HostCapabilitiesSchema.parse` validates Premiere (`supportsAtomicUndoGroup: false, supportsSequenceSnapshot: true`) and After Effects (`supportsAtomicUndoGroup: true, supportsSequenceSnapshot: false`).
5. `new PulseError("ERR_REPLAY_DETECTED", "Duplicate nonce")` exposes `.code === "ERR_REPLAY_DETECTED"` and `.toRpcError()` returns `{ code: "ERR_REPLAY_DETECTED", message: "Duplicate nonce" }`.

- [ ] **Step 2: Run protocol tests to verify they fail**

Run: `pnpm install && pnpm --filter @pulse/protocol test`
Expected: FAIL because `src/index.ts` and schema modules do not exist yet.

- [ ] **Step 3: Implement `@pulse/protocol` modules**

Implement:

- `packages/protocol/src/errors.ts`: `PulseErrorCodeSchema` containing all 13 spec error codes (`ERR_PAIRING_EXPIRED`, `ERR_PAIRING_INVALID_PIN`, `ERR_AUTH_INVALID`, `ERR_AUTH_REVOKED`, `ERR_REPLAY_DETECTED`, `ERR_TIMESTAMP_SKEW`, `ERR_FORBIDDEN_ORIGIN`, `ERR_HOST_UNREACHABLE`, `ERR_PERMISSION_DENIED`, `ERR_APPROVAL_TIMEOUT`, `ERR_INVALID_PARAMS`, `ERR_HOST_EXECUTION`, `ERR_TIMEOUT`), `RpcErrorSchema`, and `PulseError`.
- `packages/protocol/src/rpc.ts`: `PulseAppIdSchema`, `PermissionTierSchema`, `RpcRequestSchema`, `RpcResponseSchema` (discriminated union of `result` vs `error`), `EncryptedFrameEnvelopeSchema`, and `TransportErrorFrameSchema` (used for pre-decrypt transport rejections such as `ERR_AUTH_REVOKED`, `ERR_AUTH_INVALID`, `ERR_REPLAY_DETECTED`, and `ERR_TIMESTAMP_SKEW`).
- `packages/protocol/src/action-log.ts`: `ActionLogEntrySchema` with `durationMs: z.number().nonnegative().optional()`.
- `packages/protocol/src/host-adapter.ts`: `HostCapabilitiesSchema`, `ExecutionContext` (`{ requestId: string; clientId: string; tier: PermissionTier; signal?: AbortSignal }`), and `HostAdapter` interface (`getCapabilities()`, `execute<TParams, TResult>(method, params, ctx)`).
- `packages/protocol/src/index.ts`: re-export all schemas, types, and classes.

- [ ] **Step 4: Run protocol tests, typecheck, and build**

Run: `pnpm --filter @pulse/protocol build && pnpm --filter @pulse/protocol typecheck && pnpm --filter @pulse/protocol test`
Expected: PASS (all 5 tests green, clean `dist/` declarations).

- [ ] **Step 5: Commit M0 Task 2**

```bash
git add packages/protocol pnpm-lock.yaml
git commit -m "feat(protocol): add Zod RPC envelopes, error codes, action log, and HostAdapter contracts"
```

---

### Task 3: `@pulse/security` Crypto Core — Encrypted Pairing, Frame Cipher & Replay Guard

**Files:**

- Create: `packages/security/package.json`
- Create: `packages/security/tsconfig.json`
- Create: `packages/security/src/crypto/pairing.ts`
- Create: `packages/security/src/crypto/replay-guard.ts`
- Create: `packages/security/src/crypto/frame.ts`
- Create: `packages/security/src/index.ts`
- Test: `packages/security/tests/crypto.test.ts`

**Interfaces:**

- Consumes: `@pulse/protocol` (`PulseAppId`, `EncryptedFrameEnvelope`, `EncryptedFrameEnvelopeSchema`, `PulseError`).
- Produces (exported from `@pulse/security`):
  - `createPairingBundle(input: { app: PulseAppId; clientId: string; secret?: Buffer; nowMs?: number; ttlMs?: number }): Promise<{ pin: string; pairingKey: string; secret: Buffer; expiresAt: number }>` (default `ttlMs = 300_000`, 6-digit numeric PIN, `scrypt` key derivation + `AES-256-GCM`)
  - `redeemPairingBundle(input: { pairingKey: string; pin: string; nowMs?: number }): Promise<{ app: PulseAppId; clientId: string; secret: Buffer }>`
  - `class ReplayGuard` with `constructor(opts?: { maxSkewMs?: number; maxEntries?: number })` (defaults: `maxSkewMs = 30_000`, `maxEntries = 10_000`) and `checkAndRecord(clientId: string, nonce: string, timestamp: number, nowMs?: number): void`
  - `encryptFrame(payload: unknown, opts: { clientId: string; secret: Buffer; nowMs?: number }): EncryptedFrameEnvelope`
  - `decryptFrame<T>(envelope: EncryptedFrameEnvelope, opts: { secret: Buffer; replayGuard: ReplayGuard; nowMs?: number }): T`

- [ ] **Step 1: Scaffold `packages/security` and write failing crypto tests (including Review Focus items #1 & #2)**

Create `packages/security/package.json` (`"name": "@pulse/security"`, dependencies: `@pulse/protocol: "workspace:*"`, `ws`, `zod`; devDependencies: `@types/ws`) and `packages/security/tsconfig.json`.

Write `packages/security/tests/crypto.test.ts` testing:

1. `createPairingBundle` generates a 6-digit `pin` (`/^\d{6}$/`), a 32-byte `secret`, and an encrypted `pairingKey` string (`pulse-pair-v1:...`) that does NOT contain the raw secret hex/base64; `redeemPairingBundle` with the same `pin` recovers identical `app`, `clientId`, and `secret`.
2. **[Review Focus #1]** `redeemPairingBundle` throws `PulseError` with `code === "ERR_PAIRING_INVALID_PIN"` when one digit of `pin` is altered, and throws `PulseError` with `code === "ERR_PAIRING_EXPIRED"` when `nowMs` exceeds `expiresAt` (5 minutes + 1ms).
3. `encryptFrame` + `decryptFrame` round-trips a JSON-RPC request object; tampering with any byte of `ciphertext`, `iv`, `clientId`, or `hmac` throws `PulseError` with `code === "ERR_AUTH_INVALID"`.
4. **[Review Focus #2]** `decryptFrame` throws `PulseError` with `code === "ERR_REPLAY_DETECTED"` if the exact same valid envelope is decrypted a second time 100ms later.
5. **[Review Focus #2]** `decryptFrame` throws `PulseError` with `code === "ERR_TIMESTAMP_SKEW"` when `envelope.timestamp` is 31 seconds in the past or 31 seconds in the future.

- [ ] **Step 2: Run security crypto tests to verify they fail**

Run: `pnpm install && pnpm --filter @pulse/security test`
Expected: FAIL because `src/crypto/*` files do not exist yet.

- [ ] **Step 3: Implement `pairing.ts`, `replay-guard.ts`, and `frame.ts`**

- `pairing.ts`: Use Node built-in `node:crypto` (`randomBytes`, `randomInt`, `scrypt` with 16-byte salt & N=16384/r=8/p=1, `createCipheriv`/`createDecipheriv` with `aes-256-gcm`). Envelope inside `pulse-pair-v1.<base64url>` stores `{ salt, iv, authTag, ciphertext, expiresAt }`, with `expiresAt` bound as AAD so expiry cannot be extended by tampering. Check expiry BEFORE or AFTER decrypting cleanly: if tampered/wrong PIN fails GCM tag → `PulseError("ERR_PAIRING_INVALID_PIN")`; if `nowMs > expiresAt` → `PulseError("ERR_PAIRING_EXPIRED")`.
- `replay-guard.ts`: Track `Map<string, number>` keyed by `${clientId}:${nonce}` storing `timestamp`; prune entries older than `maxSkewMs` and evict oldest when size exceeds `maxEntries`. Reject `Math.abs(nowMs - timestamp) > maxSkewMs` with `ERR_TIMESTAMP_SKEW`, and existing key with `ERR_REPLAY_DETECTED`.
- `frame.ts`: Derive two independent 32-byte keys from `secret` via `crypto.hkdfSync("sha256", secret, Buffer.alloc(0), ...)` — `"pulse-enc-v1"` for AES-256-GCM and `"pulse-mac-v1"` for HMAC-SHA256. Compute HMAC over canonical `v|clientId|timestamp|nonce|iv|authTag|ciphertext`, verify with `timingSafeEqual` BEFORE decrypting, then validate with `replayGuard.checkAndRecord(...)`, then AES-GCM decrypt and `JSON.parse`.

- [ ] **Step 4: Run crypto tests and typecheck**

Run: `pnpm --filter @pulse/security test && pnpm --filter @pulse/security typecheck`
Expected: PASS (all 5 test cases green).

- [ ] **Step 5: Commit M0 Task 3**

```bash
git add packages/security pnpm-lock.yaml
git commit -m "feat(security): implement encrypted pairing, AES-256-GCM/HMAC frame cipher, and replay guard"
```

---

### Task 4: `@pulse/security` Credential Store, Atomic Discovery & Loopback WebSocket Transport

**Files:**

- Create: `packages/security/src/keystore/types.ts`
- Create: `packages/security/src/keystore/memory.ts`
- Create: `packages/security/src/keystore/windows-dpapi.ts`
- Create: `packages/security/src/transport/discovery.ts`
- Create: `packages/security/src/transport/panel-server.ts`
- Create: `packages/security/src/transport/agent-client.ts`
- Modify: `packages/security/src/index.ts`
- Test: `packages/security/tests/keystore-discovery.test.ts`

**Interfaces:**

- Consumes: `@pulse/protocol` (`PulseAppId`, `RpcRequest`, `RpcResponse`, `ActionLogEntry`, `HostAdapter`, `PulseError`), Task 3 crypto exports (`encryptFrame`, `decryptFrame`, `ReplayGuard`).
- Produces (exported from `@pulse/security`):
  - `interface SecretStore` (`saveAgentSecret`, `getAgentSecret`, `listAgentIds`, `revokeAgentSecret`)
  - `class MemorySecretStore implements SecretStore`
  - `class WindowsDpapiSecretStore implements SecretStore` (encrypts per-agent secrets via Windows DPAPI `CurrentUser` scope into a configured directory, default `%LOCALAPPDATA%\Pulse\secrets`)
  - `DEFAULT_PORTS = { premiere: 19421, "after-effects": 19422 } as const`
  - `type EndpointRecord = { app: PulseAppId; host: "127.0.0.1"; port: number; pid: number; updatedAt: number }`
  - `writeEndpointDiscovery(filePath: string, entry: EndpointRecord): Promise<void>`
  - `readEndpointDiscovery(filePath: string, app: PulseAppId): Promise<EndpointRecord | null>`
  - `class PulsePanelServer` (`constructor(opts: { app: PulseAppId; adapter: HostAdapter; secretStore: SecretStore; port?: number; discoveryFilePath?: string })`, `start(): Promise<{ port: number }>`, `stop(): Promise<void>`, `revokeClient(clientId: string): Promise<void>`, `onActionLog(listener: (entry: ActionLogEntry) => void): () => void`)
  - `class PulseAgentClient` (`constructor(opts: { app: PulseAppId; clientId: string; secretStore: SecretStore; port?: number; discoveryFilePath?: string })`, `connect(): Promise<void>`, `disconnect(): Promise<void>`, `request<TParams, TResult>(method: string, params: TParams, opts?: { tier?: PermissionTier; timeoutMs?: number }): Promise<TResult>`)

- [ ] **Step 1: Write failing tests for Keystore, Discovery, and Windows DPAPI (including Review Focus #5)**

Write `packages/security/tests/keystore-discovery.test.ts` asserting:

1. `MemorySecretStore` saves, retrieves, lists, and revokes independent secrets per `(app, clientId)` pair without cross-talk between `premiere` and `after-effects`.
2. On Windows (`process.platform === "win32"`), `WindowsDpapiSecretStore` saves a 32-byte secret to a temp directory, verifies the file on disk does NOT contain the raw secret bytes, and decrypts back the exact 32-byte `Buffer`; revoking deletes the file and returns `null` afterward.
3. `writeEndpointDiscovery` writes atomically (no leftover `.tmp` files) and merges `premiere` + `after-effects` entries in the same `endpoints.json`.
4. **[Review Focus #5]** When `endpoints.json` contains truncated/corrupt JSON (`"{broken"`), `readEndpointDiscovery` returns `null` without throwing, and `writeEndpointDiscovery` cleanly overwrites it with valid JSON.
5. **[Review Focus #5]** `PulseAgentClient.connect()` against a missing discovery file or dead port rejects with `PulseError` whose `code === "ERR_HOST_UNREACHABLE"` (never raw `ECONNREFUSED`).

- [ ] **Step 2: Run keystore & discovery tests to verify they fail**

Run: `pnpm --filter @pulse/security test tests/keystore-discovery.test.ts`
Expected: FAIL because keystore and transport modules do not exist yet.

- [ ] **Step 3: Implement `SecretStore`, `discovery.ts`, `panel-server.ts`, and `agent-client.ts`**

- `keystore/windows-dpapi.ts`: Sanitize `(app, clientId)` into safe filename `<app>__<clientId>.dpapi` (rejecting path traversal characters with `ERR_INVALID_PARAMS`), invoke `powershell.exe -NoProfile -NonInteractive -Command` loading `Add-Type -AssemblyName System.Security` and calling `[System.Security.Cryptography.ProtectedData]::Protect(..., $null, 'CurrentUser')` / `Unprotect(...)` with secret bytes piped via stdin (never command-line arguments so secrets never appear in OS process listings!).
- `transport/discovery.ts`: Write to `${filePath}.${process.pid}.${randomUUID()}.tmp`, flush, and `fs.rename` onto `filePath`. On read, catch `ENOENT` and `SyntaxError` and return `null`.
- `transport/panel-server.ts`:
  - Listen strictly on `host: "127.0.0.1"`.
  - In `verifyClient` / HTTP `upgrade` handler: if `req.headers.origin` is present (any non-empty value), destroy socket with `HTTP/1.1 403 Forbidden\r\n\r\n` _(Review Focus #3)_.
  - Track active sockets by `clientId` once authenticated on first valid frame.
  - On each incoming frame: parse `EncryptedFrameEnvelopeSchema`, look up `secretStore.getAgentSecret(app, envelope.clientId)` (if missing, send `TransportErrorFrameSchema` with `code: "ERR_AUTH_REVOKED"` and close with code `4001`), decrypt via `decryptFrame` with shared `ReplayGuard` (on `PulseError`, send `TransportErrorFrameSchema` with that exact error code), validate `RpcRequestSchema`, enqueue execution onto a strict single-flight **FIFO Promise queue** so concurrent agents never overlap `adapter.execute(...)`, emit `ActionLogEntry` (`running` then `success`/`error`) to all listeners, encrypt `RpcResponse`, and send back.
  - `revokeClient(clientId)`: calls `secretStore.revokeAgentSecret(app, clientId)` and immediately sends `TransportErrorFrameSchema` (`ERR_AUTH_REVOKED`) + terminates any open WebSocket belonging to `clientId` with close code `4001`.
- `transport/agent-client.ts`:
  - Resolve port via explicit `opts.port` or `readEndpointDiscovery(discoveryFilePath, app)`; if unreachable/refused, throw `PulseError("ERR_HOST_UNREACHABLE", ...)`.
  - Connect to `ws://127.0.0.1:${port}` without an `Origin` header, encrypt each `RpcRequest` via `encryptFrame`, await matching response `id` (with `timeoutMs` default 30s → `ERR_TIMEOUT`), handle `TransportErrorFrameSchema` by rejecting pending requests with `PulseError(frame.code, frame.message)`, otherwise decrypt response with client-side `ReplayGuard`, and throw `PulseError` if response contains `error`.
- Export all new symbols from `packages/security/src/index.ts`.

- [ ] **Step 4: Run keystore & discovery tests**

Run: `pnpm --filter @pulse/security test`
Expected: PASS (both `crypto.test.ts` and `keystore-discovery.test.ts` green).

- [ ] **Step 5: Commit M0 Task 4**

```bash
git add packages/security
git commit -m "feat(security): add DPAPI secret store, atomic endpoint discovery, and loopback WS transport"
```

---

### Task 5: End-to-End Security & Multi-Agent Concurrency Contract Test Suite

**Files:**

- Create: `packages/security/tests/transport-contract.test.ts`

**Interfaces:**

- Consumes: All exports from `@pulse/protocol` and `@pulse/security`.
- Produces: Comprehensive contract test suite verifying the full M0 exit criteria in CI without requiring Adobe installed.

- [ ] **Step 1: Write the end-to-end transport & security contract test suite (pinning Review Focus #2, #3, #4)**

Write `packages/security/tests/transport-contract.test.ts` using a deterministic `MockHostAdapter` (recording exact call start/end timestamps to prove strict FIFO serialization) and ephemeral port `0` on `127.0.0.1`, testing:

1. **Full Pairing → Authenticated RPC → Action Log:** Pair `claude-code` via `createPairingBundle`/`redeemPairingBundle`, store secret in `MemorySecretStore`, connect `PulseAgentClient`, call `ae.list_effects`, assert decrypted result matches mock output AND `onActionLog` receives `running` followed by `success` with `clientId: "claude-code"` and `durationMs >= 0`.
2. **[Review Focus #3] Browser `Origin` Rejection:** Raw `WebSocket("ws://127.0.0.1:<port>", { headers: { Origin: "https://evil.example" } })` fails HTTP upgrade with `403` and never receives any message.
3. **[Review Focus #2] Live Wire Replay Rejection:** Intercept a valid encrypted frame sent over the socket and re-send the identical raw string to the server; assert the server responds with a `TransportErrorFrame` carrying `code: "ERR_REPLAY_DETECTED"` and `MockHostAdapter.execute` was called strictly **once**.
4. **Concurrent Multi-Agent FIFO Serialization:** Connect both `claude-code` and `codex` simultaneously, fire 2 overlapping slow requests (`delayMs: 40` each) in `Promise.all`; assert both succeed with their own results and `MockHostAdapter` execution intervals never overlap (`call2.startedAt >= call1.endedAt`).
5. **[Review Focus #4] Mid-Session Per-Agent Revocation:** While both `claude-code` and `codex` are connected, call `server.revokeClient("codex")`; assert `codex`'s next request fails with `ERR_AUTH_REVOKED` (or reconnect fails with `ERR_AUTH_REVOKED`), while `claude-code` continues executing requests cleanly.

- [ ] **Step 2: Run full workspace verification (lint, typecheck, build, test)**

Run: `pnpm lint && pnpm typecheck && pnpm build && pnpm test`
Expected: All packages build cleanly, zero lint/type errors, and every unit + contract test passes on Windows 11.

- [ ] **Step 3: Commit M0 Task 5 & verify git status**

```bash
git add packages/security/tests/transport-contract.test.ts
git commit -m "test(security): add end-to-end loopback security, replay, origin, and multi-agent FIFO contract tests"
```

---

## M0 Definition of Done

- `pnpm lint`, `pnpm typecheck`, `pnpm build`, and `pnpm test` all pass with zero warnings/errors locally and in GitHub Actions CI.
- All 5 Review Focus failure modes have explicit passing automated tests.
- Ready to author and execute **M1 Plan** (`@pulse/panel-ui` + `apps/pulse-ae` full vertical slice).
