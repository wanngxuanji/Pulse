# Pulse Release & Security Audit Guide

Complete Windows 10/11 & macOS onboarding guide, live MCP registration instructions, security self-audit summary, and release verification steps across all **11 workspace packages** (**61 MCP tools** total: **33 Premiere Pro** + **28 After Effects**).

---

## 1. Prerequisites

| Requirement                | Windows 10 / 11                                                            | macOS (Apple Silicon & Intel)                                              |
| :------------------------- | :------------------------------------------------------------------------- | :------------------------------------------------------------------------- |
| **Node.js**                | `>= 20.0.0` (Node 22/24 recommended)                                       | `>= 20.0.0` (Node 22/24 recommended)                                       |
| **pnpm**                   | `11.21.0` (`corepack enable`)                                              | `11.21.0` (`corepack enable`)                                              |
| **Adobe Hosts**            | Premiere Pro / After Effects 2024+ (tested on 2025; UXP requires PR 25.6+) | Premiere Pro / After Effects 2024+ (tested on 2025; UXP requires PR 25.6+) |
| **FFmpeg / FFprobe**       | `winget install Gyan.FFmpeg` (or manual install)                           | `brew install ffmpeg`                                                      |
| **Whisper (optional)**     | `pip install faster-whisper`                                               | `pip install faster-whisper`                                               |
| **Native C++ Build Tools** | **Not required** (zero `node-gyp` addons)                                  | **Not required** (zero `node-gyp` addons)                                  |

Build all 11 workspace packages from source:

```bash
pnpm install
pnpm build
```

You can invoke the Pulse CLI either directly from the workspace build (`node tools/installer/dist/cli.js <command>`) or via `pnpm --filter @pulse/cli exec node dist/cli.js <command>`.

---

## 2. Windows 10/11 & macOS Onboarding

### Step A — Preview Setup Without Writing Files

```bash
node tools/installer/dist/cli.js setup --dry-run
```

### Step B — Deploy CEP Bundles & Register MCP Servers

#### Option 1: Project-Scoped Setup (Default — Zero Global Pollution)

Writes MCP config strictly inside your project directory and deploys CEP extensions into your Adobe CEP user folder:

```bash
node tools/installer/dist/cli.js setup --scope project --client-id claude-code
```

- **CEP extensions deployed to:**
  - Windows 10/11: `%APPDATA%\Adobe\CEP\extensions\com.pulse.premiere` & `com.pulse.ae`
  - macOS: `~/Library/Application Support/Adobe/CEP/extensions/com.pulse.premiere` & `com.pulse.ae`
- **CSXS debug mode automatically enabled (unless `--no-debug-mode`):**
  - Windows 10/11: `HKCU\Software\Adobe\CSXS.9`–`CSXS.15` `PlayerDebugMode = "1"` (`REG_SZ`)
  - macOS: `defaults write com.adobe.CSXS.9`..`CSXS.15 PlayerDebugMode -string 1`
- **Project-scope MCP config paths (atomic `.bak` backup before merge):**
  - Claude Code: `<projectDir>/.mcp.json`
  - Antigravity: `<projectDir>/.antigravity/mcp.json`
  - Codex: `<projectDir>/.codex/config.toml`
- **Symlink containment guard:** `setup --scope project` resolves `realpath` of the nearest existing ancestor for every MCP config path and rejects any symlink pointing outside `<projectDir>` (`ERR_PERMISSION_DENIED`).

#### Option 2: Live User-Global MCP Registration (Explicit Opt-In)

To register `pulse-premiere` and `pulse-ae` globally across your installed AI coding agents, explicitly pass `--scope user`:

```bash
node tools/installer/dist/cli.js setup \
  --scope user \
  --clients antigravity,claude,codex \
  --client-id claude-code
```

| Agent         | `--scope user` Config Path (Windows 10/11 & macOS) | Backup Created                         |
| :------------ | :------------------------------------------------- | :------------------------------------- |
| `claude`      | `~/.claude.json`                                   | `~/.claude.json.bak`                   |
| `antigravity` | `~/.gemini/config/mcp_config.json`                 | `~/.gemini/config/mcp_config.json.bak` |
| `codex`       | `~/.codex/config.toml`                             | `~/.codex/config.toml.bak`             |

> Existing unrelated MCP servers, top-level keys, and TOML comments are preserved verbatim. Invalid JSON/TOML fails loudly without modifying the original file.

#### macOS CEP Development Helper Scripts

For rapid macOS CEP iteration with symlinked bundles, Pulse also ships standalone POSIX shell scripts:

```bash
bash apps/pulse-premiere/scripts/dev-deploy-mac.sh --symlink --enable-debug-mode
bash apps/pulse-ae/scripts/dev-deploy-mac.sh --symlink --enable-debug-mode
```

### Step C — Pair Your AI Agent with Each Adobe Host

1. Restart **Adobe Premiere Pro 2025** and/or **Adobe After Effects 2025** after enabling CSXS debug mode.
2. Open **Window → Extensions → Pulse — Premiere Pro** or **Window → Extensions → Pulse — After Effects**.
3. Open the **Security** tab (**Pair New Client**), enter your `clientId` (matching `--client-id` from `pulse setup`), and click **Generate Pairing Key**.
4. Redeem the 5-minute pairing bundle and verify loopback connectivity:

```bash
node tools/installer/dist/cli.js pair \
  --key "pulse-pair-v1.<redacted-bundle>" \
  --pin "<6-digit-pin>" \
  --verify
```

**Credential storage at rest:**

- **Windows 10/11:** Encrypted via `WindowsDpapiSecretStore` (`CurrentUser` DPAPI) in `%LOCALAPPDATA%\Pulse\secrets\*.dpapi`.
- **macOS:** Stored via `MacOsKeychainSecretStore` (`/usr/bin/security -i` over stdin, service `com.pulse.mcp.<app>`) with a non-secret slot index in `~/Library/Application Support/Pulse/secrets/index.json`.
- Zero raw secret bytes, pairing keys, or PINs are printed to stdout/stderr or written in plaintext.

### Step D — Verify Environment with `pulse doctor --json` & `pulse diagnostics --json`

```bash
node tools/installer/dist/cli.js doctor --json
node tools/installer/dist/cli.js diagnostics --json
```

`pulse doctor` is strictly read-only and reports status for:

- Node.js runtime (`>= 20`)
- Adobe Premiere Pro & After Effects installations (2024–2026+)
- Deployed CEP bundles (`com.pulse.premiere`, `com.pulse.ae`)
- Platform `CSXS.9`–`CSXS.15` `PlayerDebugMode` flags (`REG_SZ` / `-string`, failing on `REG_DWORD` / wrong type) and CEP signature failure logs
- `ffmpeg` & `ffprobe` availability on `PATH`
- Optional Python `faster-whisper` availability
- Live loopback endpoint discovery (`endpoints.json`)
- Paired client slot IDs (IDs only via `listAgentIds` — never reads secret bytes)
- MCP configuration registration for the selected scope and clients

`pulse diagnostics [--json]` wraps `runDoctor` with allowlisted environment fields (`PULSE_CLIENT_ID`, `PULSE_PREMIERE_RUNTIME`, `CI`, `NODE_ENV`) and runs fail-closed redaction (`[REDACTED]`) before emitting any shareable support report.

---

## 3. Verified Capabilities & Tool Inventory

| Package / Subsystem        | Verified Capabilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| :------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`@pulse/premiere-mcp`**  | **33 tools** = **25 Premiere Pro tools** (`premiere_get_live_context`, `premiere_get_edit_context`, `premiere_list_installed_assets`, `premiere_inspect_clip_effects`, `premiere_place_mogrt`, `premiere_batch_execute`, `premiere_duck_music` speech-aware music ducking, `premiere_capture_frame`, `premiere_capture_clip`, silent `_Pulse_Backups` checkpoint pruning, `premiere_extract_project_style`, and core timeline/track/marker/caption/export tools) + **8 Media/SFX Engine tools** (`media_probe`, `media_detect_silences`, `media_detect_beats`, `media_detect_scenes`, `media_analyze_loudness`, `media_search_sfx`, `media_transcribe`, `media_extract_reference_breakdown`).                                                                                                          |
| **`@pulse/ae-mcp`**        | **28 After Effects tools** (27 host RPC bridge methods including `ae_get_live_context`, `ae_get_edit_context`, `ae_get_layer_properties` with deep `.aep` `includeKeyframes`/`includeShapePaths`/`nonDefaultOnly`, `ae_capture_frame` single & multi-frame contact sheets, `ae_capture_clip` with `aerender` GPU-OOM software fallback & pure-JS PNG filmstrip fallback, `ae_essential_graphics` controller binding, `ae_render_overlay` alpha `.mov`/`.mogrt` export with poster patching, `ae_modify_layer` including `audioEnabled`, `ae_precompose`, `ae_style_text` with `characterRanges`, `ae_text_animate`, `ae_mask_and_matte`, `ae_layout`, `ae_shape_ops`, `ae_scene_3d`, `ae_list_fonts`, `ae_sample_comp`, `ae_batch_execute` with 14-check `reviewMotion` + `ae_extract_project_style`). |
| **`@pulse/panel-ui`**      | Dark-graphite CEP panel UI (`#0f0f10` / `#141416` / `#1c1c1f`, `#4cc38a` accent) with `LiveContextBar` (active sequence/comp, `tabular-nums` timecode, selection labels, `Refresh` + `Snapshot`/`Undo` quick actions), readiness strip (`Bridge`, `Project`, `Active Target`), `MCP Config` modal, lock refusal counter (`lockedRefusedCount`), adaptive live context polling isolated from the Action Log, Pairing Wizard, Effect Catalog, Confirm Mode controls, and `CSEvent` IPC host/controller (`KeepAliveIpcHost`, `CepIpcPanelController`).                                                                                                                                                                                                                                                    |
| **`@pulse/skill-manager`** | Project-scoped skill catalog/installer for `.agents/skills/` (**5** first-party `pulse-*` skills under the Pulse Source-Available License) + deterministic project/video learning extractors (zero external LLM API keys).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

---

## 4. Verified Security Audit Summary

All 6 core loopback & cryptographic security boundaries are verified directly against live `PulsePanelServer`, `PulseAgentClient`, `ReplayGuard`, `encryptFrame`/`decryptFrame`, and `createPairingBundle`/`redeemPairingBundle` in `packages/security/tests/threat-model-audit.test.ts`:

1. **Browser CSWSH blocked:** WebSocket upgrade with `Origin: https://evil.example` rejected with HTTP `403` and zero host executions.
2. **Frame confidentiality & integrity:** Tampered AES-256-GCM ciphertext, GCM `authTag`, and HMAC-SHA256 tag all rejected with `ERR_AUTH_INVALID` and zero host executions without polluting `ReplayGuard`.
3. **Replay & clock-skew protection:** Duplicate nonces rejected with `ERR_REPLAY_DETECTED`; timestamps outside `±30s` rejected with `ERR_TIMESTAMP_SKEW` in both direct `ReplayGuard` and live transport checks.
4. **Per-client revocation isolation:** Revoking `client-a` immediately disconnects and rejects `client-a` (`ERR_AUTH_REVOKED`) while sibling paired client `client-b` continues uninterrupted.
5. **Default destructive gate & Confirm Mode:** `allowDestructive: false` blocks destructive calls (`ERR_PERMISSION_DENIED`); `confirmMutations: true` blocks mutations on reject (`ERR_PERMISSION_DENIED`) or timeout (`ERR_APPROVAL_TIMEOUT`) with zero host mutations while allowing `read` calls.
6. **Pairing PIN confidentiality:** Wrong or malformed PIN attempts fail with `ERR_PAIRING_INVALID_PIN` with zero leakage of raw secret bytes (hex/base64/base64url) or PINs.

Additional hardened parsers & host boundaries verified across the monorepo (see [`SECURITY.md`](../../SECURITY.md) for full file/test mappings):

- **3-extension CEP process-ownership boundary:** Each CEP 12 bundle (`com.pulse.premiere` and `com.pulse.ae`) splits into `com.pulse.<app>.keepalive` (invisible `Custom` extension started on `applicationActivate`), `com.pulse.<app>.panel` (`Panel` UI), and `com.pulse.<app>.approval` (`Modeless` approval prompt). Only `com.pulse.<app>.keepalive` owns `PulsePanelServer`, `SecretStore`, and `evalScript`; `panel` and `approval` communicate solely over internal `APPLICATION`-scope `CSEvent` IPC (`com.pulse.<app>.ipc.*`) with zero direct secret or host-script access (`packages/panel-ui/src/cep-ipc.ts`, `apps/pulse-ae/cep-plugin/tests/panel-runtime.test.ts`, `apps/pulse-premiere/cep-plugin/tests/premiere-panel-runtime.test.ts`).
- **Redacted `pulse diagnostics [--json]`:** Sanitizes secret-named object keys, `Authorization` headers (Bearer/Basic/Digest/Token/ApiKey/raw/quoted), `pulse-pair-v*` bundles, PEM private keys, and 40+ hex secrets recursively (`tools/installer/src/commands/diagnostics.ts`).
- Windows 11 DPAPI & macOS Keychain secret-store parity (`packages/security/tests/keystore-discovery.test.ts`, `packages/security/tests/macos-keychain.test.ts`)
- `.mogrt` ZIP bomb & traversal caps (`apps/pulse-premiere/cep-plugin/tests/asset-scanner.test.ts`)
- Pure-JS PNG decompression bomb & CRC32 guards (`packages/media-engine/tests/png-utils.test.ts`, `apps/pulse-premiere/cep-plugin/tests/capture-clip.test.ts`, `apps/pulse-ae/cep-plugin/tests/ae-capture-clip.test.ts`)
- FFmpeg `-protocol_whitelist file,pipe` SSRF protection & orphan-proof process-tree cleanup (`packages/media-engine/tests/ffmpeg-runner.test.ts`, `packages/media-engine/tests/sfx-and-publish.test.ts`)
- Project-scope skill & MCP symlink containment (`packages/skill-manager/tests/skill-manager.test.ts`, `tools/installer/tests/macos-and-security.test.ts`)

---

## 5. Standard Pre-Release Verification Procedure

Run these verification steps before cutting any new version tag on `https://github.com/wanngxuanji/Pulse`:

1. **CI Matrix Green:** Confirm `.github/workflows/ci.yml` passes `lint`, `format:check`, `typecheck`, `build`, and `test` across `windows-latest`, `ubuntu-latest`, and `macos-latest`.
2. **Full Local Verification:** Run `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, and `node tools/installer/dist/cli.js doctor --json`.
3. **Real Adobe Host Smoke Tests:** Spot-check [Premiere Pro 2025 Smoke Checklist](premiere-2025-smoke-checklist.md) and [After Effects 2025 Smoke Checklist](ae-2025-smoke-checklist.md) against live Adobe hosts.
4. **License & Secret Audit:** Confirm root `LICENSE` (Pulse Source-Available License), `"license": "SEE LICENSE IN LICENSE"` across all 11 workspace `package.json` manifests, and zero committed `.env` files, pairing keys, or `.dpapi` blobs.
5. **Version Tag & Release Notes:** Bump versions consistently across workspace `package.json` files when cutting a new release, push the tag, and publish GitHub Release notes.
