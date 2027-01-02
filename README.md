<p align="center">
  <img src="docs/brand/pulse-mark-trimmed.png" alt="Pulse logo" width="112" />
</p>

<h1 align="center">Pulse</h1>

<p align="center">
  Local MCP servers and Adobe CEP 12 panels for Premiere Pro and After Effects (2024+, tested on 2025) on Windows 10/11 and macOS.
</p>

Pulse connects local AI coding agents (Claude Code, Antigravity, Codex) to running instances of Adobe Premiere Pro and Adobe After Effects over an encrypted loopback WebSocket. Each Adobe app runs its own CEP 12 panel and pairs with a dedicated `stdio` MCP server:

- `pulse-premiere` on `127.0.0.1:19421` exposes 33 MCP tools (25 Premiere Pro tools, including speech-aware `premiere_duck_music`, and 8 local FFmpeg/SFX tools with single-pass visual QA, fail-closed audio/mix preflight, and multi-`-ss` batch keyframe capture) plus the `pulse://premiere/live-context` resource.
- `pulse-ae` on `127.0.0.1:19422` exposes 28 MCP tools for After Effects compositions, layers, text animators, rich `characterRanges` styling, 2D affine layout (`ae_layout`), multi-group vector shapes and layer styles (`ae_shape_ops`), 3D cameras/rigs/lights (`ae_scene_3d`), font discovery (`ae_list_fonts`), multi-timestamp comp sampling (`ae_sample_comp`), atomic `replaceKeyframes` updates (`ae_set_property`), deep `.aep` introspection (`includeKeyframes`, `includeShapePaths`, `nonDefaultOnly`), 14-check `reviewMotion` proofing, masks, effects, Essential Graphics (`ae_essential_graphics`), alpha overlay/MOGRT export, and rendering plus the `pulse://ae/live-context` resource.

![Pulse CEP panels showing Premiere Pro Activity Log with Live Context Bar, After Effects Plugin Catalog, and Security pairing controls](docs/assets/pulse-panel-v1.png)

## How it works

1. Each Adobe CEP 12 bundle (`com.pulse.premiere` / `com.pulse.ae`) uses a 3-extension keep-alive architecture (`keepalive` + `panel` + `approval`): an invisible `keepalive` extension starts on `applicationActivate` and owns `PulsePanelServer` (bound strictly to `127.0.0.1`), `SecretStore`, and `evalScript`, while the dockable `panel` UI and modeless `approval` dialog communicate with it over internal `CSEvent` IPC.
2. Pairing happens once per agent client using a 5-minute key (`pulse-pair-v1.*`) and a 6-digit PIN generated inside the Adobe panel.
3. Paired credentials stay in OS storage: Windows DPAPI (`WindowsDpapiSecretStore`) on Windows 10/11, or macOS Keychain (`MacOsKeychainSecretStore`) on macOS.
4. On WebSocket connect, client and host run a mutual challenge-response handshake and derive an ephemeral HKDF-SHA256 session key (reading OS storage once per connection). Every subsequent RPC frame is encrypted with AES-256-GCM, authenticated with HMAC-SHA256, and checked against a `+/-30s` timestamp and nonce replay window. Browser WebSocket upgrades carrying an `Origin` header are rejected with HTTP 403.
5. In-app controls let you inspect live sequence or composition state (active target, timecode, selected clips or layers) alongside a Panel readiness strip (`Bridge`, `Project`, `Active Target`), copy a secret-free client config via the `MCP Config` modal, monitor refused lock attempts (`lockedRefusedCount`), review every tool call in the Activity Log, keep Confirm Mode on for mutations, and block destructive actions by default.

## Visual inspection from Adobe hosts

Both MCP servers return rendered frames directly to the agent as PNG images so edits can be verified against the actual timeline output.

- Single frames and multi-frame contact sheets via `premiere_capture_frame` and `ae_capture_frame`.
- Short MP4 clip exports with stitched filmstrip fallbacks via `premiere_capture_clip` and `ae_capture_clip` (including in-host Render Queue MP4 preview for unsaved/dirty projects (`render_preview_clip`), `aerender` GPU-OOM software fallback, and single-pass `signalstats` + `tblend` visual QA for black-frame, contrast, and freeze checks).

![Kinetic Ice Cyan ident built and rendered live in Adobe After Effects 2025 via Pulse MCP](docs/assets/ae-wanng-ident-demo.gif)

_Live After Effects 2025 ident (`wanng` / `@wanngxuanji`) authored from scratch through Pulse MCP (`ae_create_comp`, `ae_shape_ops` Bezier Trim Paths & Pucker/Bloat, `ae_text_animate`, damped-sine expressions via `ae_set_property`, `ae_apply_effect`, and in-host `ae_capture_clip` MP4 + FFmpeg Visual QA)._

![Four-frame contact sheet rendered out of Adobe After Effects 2025 via ae_capture_frame](docs/assets/ae-glitch-contact-sheet.png)

_Contact sheet rendered from After Effects 2025 through `ae_capture_frame` across glitch-in, hold, glitch-out, and clean-off frames._

## Requirements

| Dependency                                        | Windows 10 / 11                                                            | macOS                                                                      |
| :------------------------------------------------ | :------------------------------------------------------------------------- | :------------------------------------------------------------------------- |
| Node.js                                           | `>= 20.0.0` (tested on 22 and 24)                                          | `>= 20.0.0` (tested on 22 and 24)                                          |
| pnpm                                              | `11.21.0`                                                                  | `11.21.0`                                                                  |
| Adobe host                                        | Premiere Pro / After Effects 2024+ (tested on 2025; UXP requires PR 25.6+) | Premiere Pro / After Effects 2024+ (tested on 2025; UXP requires PR 25.6+) |
| FFmpeg and FFprobe (optional, for media tools)    | `winget install Gyan.FFmpeg` (or manual install)                           | `brew install ffmpeg`                                                      |
| faster-whisper (optional, for `media_transcribe`) | `pip install faster-whisper`                                               | `pip install faster-whisper`                                               |

Core packages use pure JavaScript and TypeScript with no `node-gyp` native addons.

## Quick start

### 1. Build the workspace

```bash
pnpm install
pnpm build
```

### 2. Deploy CEP extensions and register MCP servers

Preview changes without writing files:

```bash
node tools/installer/dist/cli.js setup --dry-run
```

Write project-scoped MCP configs (default; does not touch user-global files):

```bash
node tools/installer/dist/cli.js setup --client-id claude-code
```

Register globally for Antigravity, Claude Code, and Codex when you want Pulse available across all workspaces:

```bash
node tools/installer/dist/cli.js setup --scope user --clients antigravity,claude,codex --client-id antigravity
```

Pass `--skip-skills` if you do not want skills copied into the selected scope. Existing MCP configs are backed up to `.bak` before merging.

### 3. Pair with Premiere Pro or After Effects

1. Restart Premiere Pro or After Effects after `setup` enables CSXS debug mode.
2. Open `Window > Extensions > Pulse — Premiere Pro` or `Window > Extensions > Pulse — After Effects`.
3. Open the Security tab, enter the same client ID passed to `setup`, and click Start Pairing.
4. Redeem the pairing bundle and verify the loopback connection:

```bash
node tools/installer/dist/cli.js pair --key "pulse-pair-v1.<bundle>" --pin "<6-digit-pin>" --verify
```

### 4. Check installation status

```bash
node tools/installer/dist/cli.js doctor --json
node tools/installer/dist/cli.js diagnostics --json
```

`doctor` is read-only. It checks Node.js, Adobe installs, deployed CEP folders, pure-Node CEP XMLDSig signatures (passing without `CSXS` debug mode when signed bundles verify), `CSXS` debug flags when unsigned, `ffmpeg`/`ffprobe`, paired client IDs (without reading secret bytes), live loopback discovery files, and MCP config entries. `setup` tracks deployed CEP bundle metadata (`version`, `contentSha256`, `signed` status) in an external `installed-cep-hash.json` store (keeping `META-INF/signatures.xml` intact) with semver version downgrade protection. `diagnostics` wraps `doctor` with allowlisted environment metadata into a strictly redacted support bundle.

## Prebuilt release artifacts & packaging (v1.5.0)

Version tags (`v*`) run `.github/workflows/release.yml` (full CI verification gate, CEP signing + pure-Node XMLDSig verification, deterministic artifact packing, and isolated consumer MCP smoke testing) to publish verified release assets with `SHA256SUMS.txt`:

- **Signed CEP bundles:** `pulse-premiere-cep-v<version>.zip` / `.zxp` and `pulse-ae-cep-v<version>.zip` / `.zxp` (built and verified via `scripts/sign-cep.mjs` and `scripts/verify-cep-signature.mjs`).
- **Zero-UDT Premiere Pro UXP package:** `pulse-premiere-uxp-v<version>.ccx` (deterministic pure-Node ZIP built via `scripts/build-uxp-ccx.mjs`, installable via Adobe UPIA without UXP Developer Tool).
- **MCP bundles:** `pulse-premiere-mcp-v<version>.mcpb` and `pulse-ae-mcp-v<version>.mcpb` (packaged via `scripts/package-release-artifacts.mjs`).
- **Consumer smoke check:** `node scripts/smoke-consumer.mjs --json` validates packed `.tgz` tarball hygiene and runs live `StdioClientTransport` MCP handshakes against `@pulse/ae-mcp` (28 tools) and `@pulse/premiere-mcp` (33 tools) on isolated endpoints.

## Workspace layout

| Package                      | Path                             | Purpose                                                                                                                                                                                                                                                   |
| :--------------------------- | :------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@pulse/protocol`            | `packages/protocol`              | JSON-RPC 2.0 schemas, error codes, host capability types, and `HostAdapter` interface                                                                                                                                                                     |
| `@pulse/security`            | `packages/security`              | Pairing bundles, AES-256-GCM + HMAC WebSocket transport, replay guard, approval gate, DPAPI and Keychain stores                                                                                                                                           |
| `@pulse/media-engine`        | `packages/media-engine`          | FFmpeg/FFprobe runner (`-protocol_whitelist file,pipe`), input triage, fail-closed audio/mix preflight, single-pass `signalstats`/`tblend` clip QA, multi-`-ss` batch keyframe capture, silence/beat/scene/loudness analysis, PNG compositing, SFX search |
| `@pulse/skill-manager`       | `packages/skill-manager`         | Project-scoped skill catalog (`.agents/skills/pulse-*`, 5 first-party Pulse skills) and deterministic project/video style extractors                                                                                                                      |
| `@pulse/panel-ui`            | `packages/panel-ui`              | React 19 CEP panel UI (`LiveContextBar`, readiness strip, `MCP Config` modal, lock refusal counter, Activity Log, Plugin Catalog, Security, `CSEvent` IPC)                                                                                                |
| `@pulse/premiere-cep-plugin` | `apps/pulse-premiere/cep-plugin` | Premiere Pro 3-extension CEP 12 bundle (`keepalive` + `panel` + `approval`), ES3 ExtendScript host, `.mogrt`/LUT/QE scanner, `_Pulse_Backups`, capture                                                                                                    |
| `@pulse/premiere-uxp-plugin` | `apps/pulse-premiere/uxp-plugin` | Premiere Pro 25.6+ UXP v5 plugin, `PremiereUxpHostAdapter`, and `PulseUxpBridge` loopback sidecar (parallel runtime alongside CEP)                                                                                                                        |
| `@pulse/premiere-mcp`        | `apps/pulse-premiere/mcp-server` | `stdio` MCP server exposing 33 tools (25 Premiere Pro + 8 Media/SFX) and `pulse://premiere/live-context`                                                                                                                                                  |
| `@pulse/ae-cep-plugin`       | `apps/pulse-ae/cep-plugin`       | After Effects 3-extension CEP 12 bundle (`keepalive` + `panel` + `approval`), ES3 ExtendScript host, 14-check motion proofing, `aerender` capture                                                                                                         |
| `@pulse/ae-mcp`              | `apps/pulse-ae/mcp-server`       | `stdio` MCP server exposing 28 After Effects tools and `pulse://ae/live-context`                                                                                                                                                                          |
| `@pulse/cli`                 | `tools/installer`                | Cross-platform CLI (`setup`, `pair`, `doctor`, `diagnostics`, `uxp-bridge`, `skills list`, `skills install`), pure-Node CEP XMLDSig verifier, external `installed-cep-hash.json` store, and UPIA `.ccx` installer                                         |

## Development commands

```bash
pnpm build
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
node scripts/smoke-consumer.mjs --json
```

## Documentation

- [Release and Security Audit Guide](docs/guides/v1-release-and-security-audit.md)
- [Security Policy and Threat Model](SECURITY.md)
- [CLI, Co-Editor, Motion, and Learning Guide](docs/guides/m3-cli-and-coeditor-guide.md)
- [Premiere Pro 2025 Smoke Checklist](docs/guides/premiere-2025-smoke-checklist.md)
- [After Effects 2025 Smoke Checklist](docs/guides/ae-2025-smoke-checklist.md)
- [Premiere Pro UXP Parity Audit](docs/architecture/premiere-uxp-parity-audit.md)
- [Skills Catalog](docs/skills-catalog.md)

## Development Note

Pulse is a personal, solo-developed project published for reference and personal use. Unsolicited external pull requests are not accepted.

## License

Pulse Source-Available License (personal, non-commercial use only). See [LICENSE](LICENSE).
