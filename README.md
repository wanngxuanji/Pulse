<p align="center">
  <img src="docs/brand/shanying-mark.png" alt="Shanying" width="120" />
</p>

<h1 align="center">Shanying (闪影)</h1>

<p align="center">
  Local MCP servers and Adobe CEP 12 / UXP panels for controlling Premiere Pro and After Effects from AI coding agents.
</p>

<p align="center">
  <img src="docs/assets/ae-wanng-ident-demo.gif" alt="After Effects kinetic ident built live through Shanying MCP" width="720" />
</p>

<p align="center">
  <sub>Built and rendered live in Adobe After Effects 2025 via Shanying MCP (comps, Bezier Trim Paths, text animators, expressions, effects, and in-host MP4 preview).</sub>
</p>

---

## Overview

Shanying connects local MCP clients (Claude Code, Antigravity, Codex) directly to running instances of **Adobe Premiere Pro** and **Adobe After Effects** (2024+, tested on 2025) on Windows 10/11 and macOS.

Each host runs a dockable panel inside Adobe and pairs with a local `stdio` MCP server over an encrypted loopback WebSocket:

| Host              | Server                      | Tools | What it covers                                                                                                                                                                                   |
| :---------------- | :-------------------------- | :---: | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Premiere Pro**  | `pulse-premiere` (`:19421`) |  33   | Timeline edits, clips, tracks, markers, MOGRTs, effects, speech-aware music ducking, sequence backups, frame/clip capture, plus 8 local FFmpeg/SFX analysis tools.                               |
| **After Effects** | `pulse-ae` (`:19422`)       |  28   | Comps, layers, text animators, vector shape groups, masks, 3D cameras/lights, deep `.aep` inspection, expressions, effects, Essential Graphics, alpha/MOGRT export, and live frame/clip capture. |

![Shanying panel showing Activity, Plugins, and Security tabs](docs/assets/shanying-panel-v2.png)

> Note: **Shanying** is the repository and UI name. Package scopes (`@pulse/*`), CEP bundle IDs (`com.pulse.*`), MCP server keys (`pulse-premiere`, `pulse-ae`), and tool names stay `pulse-*` to preserve compatibility with existing v1.x configs.

## Security model

- **Loopback only:** Host servers bind strictly to `127.0.0.1` and reject browser upgrades that send an `Origin` header.
- **One-time PIN pairing:** Each agent client pairs once using a 5-minute key and 6-digit PIN generated inside the Adobe panel. Credentials are stored in Windows DPAPI or macOS Keychain.
- **Encrypted RPC:** Connections derive an ephemeral session key via challenge-response handshake, encrypt every frame with AES-256-GCM + HMAC-SHA256, and enforce a `+/-30s` replay window.
- **In-app safeguards:** Confirm mode pauses before edits, destructive deletes are blocked by default, and the header lock button halts incoming requests immediately.

## Requirements

- **Node.js** `>= 20.0.0` and **pnpm** `11.21.0`
- **Adobe Premiere Pro** or **After Effects** 2024+ (Premiere UXP runtime requires 25.6+)
- **FFmpeg / FFprobe** _(optional, required for media analysis and visual QA)_
- **faster-whisper** _(optional, required for `media_transcribe`)_

## Quick start

### 1. Build

```bash
pnpm install
pnpm build
```

### 2. Deploy panels and register MCP servers

Preview without writing files:

```bash
node tools/installer/dist/cli.js setup --dry-run
```

Register project-scoped MCP configs (default):

```bash
node tools/installer/dist/cli.js setup --client-id claude-code
```

Or register globally across workspaces:

```bash
node tools/installer/dist/cli.js setup --scope user --clients antigravity,claude,codex --client-id antigravity
```

### 3. Pair inside Adobe

1. Restart Premiere Pro or After Effects so the CEP panel loads.
2. Open `Window > Extensions > Shanying`.
3. In the **Security** tab, choose your client ID and click **Pair**.
4. Redeem the key and PIN from your terminal:

```bash
node tools/installer/dist/cli.js pair --key "pulse-pair-v1.<bundle>" --pin "<6-digit-pin>" --verify
```

### 4. Verify setup

```bash
node tools/installer/dist/cli.js doctor --json
```

## Releases

Tagged builds (`v*`) run `.github/workflows/release.yml` across Windows, macOS, and Linux and publish signed CEP bundles (`.zip`/`.zxp`), the Premiere UXP package (`.ccx`), standalone MCP bundles (`.mcpb`), and `SHA256SUMS.txt`.

## Workspace

| Path                     | Package                | Role                                                         |
| :----------------------- | :--------------------- | :----------------------------------------------------------- |
| `packages/protocol`      | `@pulse/protocol`      | RPC schemas, error codes, host adapter contracts             |
| `packages/security`      | `@pulse/security`      | Pairing, encrypted WebSocket transport, OS keystores         |
| `packages/media-engine`  | `@pulse/media-engine`  | FFmpeg runner, audio/video analysis, visual QA, SFX search   |
| `packages/panel-ui`      | `@pulse/panel-ui`      | React 19 CEP panel interface and IPC bridge                  |
| `packages/skill-manager` | `@pulse/skill-manager` | Project skills and deterministic style extractors            |
| `apps/pulse-premiere/*`  | `@pulse/premiere-*`    | Premiere Pro CEP/UXP plugins and 33-tool MCP server          |
| `apps/pulse-ae/*`        | `@pulse/ae-*`          | After Effects CEP plugin and 28-tool MCP server              |
| `tools/installer`        | `@pulse/cli`           | `setup`, `pair`, `doctor`, `diagnostics`, UXP/CEP installers |

## Development

```bash
pnpm build
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
node scripts/smoke-consumer.mjs --json
```

## Guides

- [Release and Security Audit Guide](docs/guides/v1-release-and-security-audit.md)
- [Security Policy and Threat Model](SECURITY.md)
- [CLI, Co-Editor, Motion, and Learning Guide](docs/guides/m3-cli-and-coeditor-guide.md)
- [Premiere Pro 2025 Smoke Checklist](docs/guides/premiere-2025-smoke-checklist.md)
- [After Effects 2025 Smoke Checklist](docs/guides/ae-2025-smoke-checklist.md)
- [Premiere Pro UXP Parity Audit](docs/architecture/premiere-uxp-parity-audit.md)
- [Skills Catalog](docs/skills-catalog.md)

## License

Solo-developed personal project; unsolicited pull requests are not accepted. Licensed under the Shanying Source-Available License (personal, non-commercial use only). See [LICENSE](LICENSE).
