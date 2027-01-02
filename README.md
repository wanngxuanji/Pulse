<p align="center">
  <img src="docs/brand/shanying-mark.png" alt="Shanying logo" width="136" />
</p>

<h1 align="center">Shanying · 闪影</h1>

<p align="center">
  <strong>Local encrypted MCP studio &amp; Adobe CEP 12 / UXP panels for Premiere Pro and After Effects.</strong><br/>
  Connect local AI coding agents (Claude Code, Antigravity, Codex) directly to live Adobe timelines and compositions on Windows 10/11 and macOS.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/release-v1.5.0-06B6D4?style=flat-square&labelColor=0D1117" alt="Release v1.5.0" />
  <img src="https://img.shields.io/badge/Adobe-PR%20%26%20AE%202024%2B-22D3EE?style=flat-square&labelColor=0D1117" alt="Adobe PR and AE 2024+" />
  <img src="https://img.shields.io/badge/MCP%20Tools-61%20(33%20PR%20%2B%2028%20AE)-38BDF8?style=flat-square&labelColor=0D1117" alt="61 MCP Tools" />
  <img src="https://img.shields.io/badge/OS-Windows%2010%2F11%20%C2%B7%20macOS-64748B?style=flat-square&labelColor=0D1117" alt="Windows 10/11 and macOS" />
  <img src="https://img.shields.io/badge/License-Source--Available-1E293B?style=flat-square&labelColor=0D1117" alt="Source-Available License" />
</p>

<p align="center">
  <a href="#live-showcase">Live Showcase</a> ·
  <a href="#two-hosts-61-mcp-tools">Capabilities</a> ·
  <a href="#architecture--security">Architecture</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#prebuilt-release-artifacts-v150">Releases</a> ·
  <a href="#workspace-layout">Workspace</a>
</p>

---

## Live Showcase

Every mutation can be inspected visually against the real Adobe render output — single frames, multi-frame contact sheets, and in-host MP4 preview clips with FFmpeg Visual QA.

<p align="center">
  <img src="docs/assets/ae-wanng-ident-demo.gif" alt="Kinetic Ice Cyan ident built and rendered live in Adobe After Effects 2025 via Shanying MCP" width="760" />
</p>

<p align="center">
  <em>Live After Effects 2025 kinetic Ice Cyan ident (<code>wanng</code> / <code>@wanngxuanji</code>) authored end-to-end through Shanying MCP — <code>ae_create_comp</code>, <code>ae_shape_ops</code> Bezier Trim Paths &amp; Pucker/Bloat, <code>ae_text_animate</code>, damped-sine expressions via <code>ae_set_property</code>, <code>ae_apply_effect</code>, and in-host <code>ae_capture_clip</code> MP4 + FFmpeg Visual QA.</em>
</p>

<details>
<summary><strong>More visual outputs: In-App CEP Panels &amp; Multi-Frame Contact Sheet</strong></summary>

<br/>

![Shanying CEP panels showing Premiere Pro Activity Log with Live Context Bar, After Effects Plugin Catalog, and Security pairing controls](docs/assets/pulse-panel-v1.png)

_Docked Adobe CEP 12 panels with Live Context Bar, readiness strip (`Bridge`, `Project`, `Active Target`), Activity Log, installed Plugin Catalog, one-click `MCP Config` modal, and Security pairing controls._

![Four-frame contact sheet rendered out of Adobe After Effects 2025 via ae_capture_frame](docs/assets/ae-glitch-contact-sheet.png)

_Four-frame contact sheet returned directly to the agent via `ae_capture_frame` across glitch-in, hold, glitch-out, and clean-off frames._

</details>

---

## Two Hosts, 61 MCP Tools

Each Adobe host runs its own CEP 12 panel (plus a parallel Premiere Pro 25.6+ UXP v5 runtime) and pairs with a dedicated `stdio` MCP server over an encrypted loopback WebSocket:

| Host                    | Server &amp; Endpoint                                                      | Tools  | Core Capabilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| :---------------------- | :------------------------------------------------------------------------- | :----: | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Adobe Premiere Pro**  | `pulse-premiere`<br/>`127.0.0.1:19421`<br/>`pulse://premiere/live-context` | **33** | 25 Premiere Pro co-editor tools (timeline, tracks, clips, razors, markers, MOGRTs, effects/transitions, speech-aware `premiere_duck_music`, `_Pulse_Backups` checkpoints, live frame &amp; clip capture) + 8 local FFmpeg/SFX tools (loudness, beat/scene/silence detection, Whisper transcription, fail-closed audio/mix preflight, single-pass `signalstats` + `tblend` visual QA, multi-`-ss` batch keyframe capture).                                                                                                                                                                                                                                             |
| **Adobe After Effects** | `pulse-ae`<br/>`127.0.0.1:19422`<br/>`pulse://ae/live-context`             | **28** | Compositions, layers, kinetic text animators, rich `characterRanges` styling, 2D affine layout (`ae_layout`), multi-group vector shapes &amp; layer styles (`ae_shape_ops`), 3D cameras/rigs/lights (`ae_scene_3d`), font discovery (`ae_list_fonts`), multi-timestamp comp sampling (`ae_sample_comp`), atomic `replaceKeyframes` updates (`ae_set_property`), deep `.aep` introspection (`includeKeyframes`, `includeShapePaths`, `nonDefaultOnly`), 14-check `reviewMotion` proofing, masks, Essential Graphics (`ae_essential_graphics`), alpha overlay/MOGRT export, and in-host Render Queue MP4 preview (`ae_capture_clip`) with `aerender` software fallback. |

> **Compatibility Note:** **Shanying (闪影)** is the project and UI brand name. Internal workspace packages (`@pulse/*`), CEP bundle IDs (`com.pulse.*`), MCP server keys (`pulse-premiere`, `pulse-ae`), and tool names intentionally remain `pulse-*` so existing v1.x MCP configurations and scripts continue to work without breaking changes.

---

## Architecture &amp; Security

1. **3-Extension Keep-Alive CEP 12 Architecture:** Each bundle (`com.pulse.premiere` / `com.pulse.ae`) runs `keepalive` + `panel` + `approval`. An invisible `keepalive` extension starts on `applicationActivate` and owns `PulsePanelServer` (bound strictly to `127.0.0.1`), `SecretStore`, and `evalScript`, while the dockable `panel` UI and modeless `approval` dialog talk to it over internal `CSEvent` IPC.
2. **One-Time PIN Pairing:** Pairing happens once per agent client using a 5-minute key (`pulse-pair-v1.*`) and a 6-digit PIN generated inside the Adobe panel.
3. **OS-Native Credential Storage:** Paired credentials stay in Windows DPAPI (`WindowsDpapiSecretStore`) on Windows 10/11 or macOS Keychain (`MacOsKeychainSecretStore`) on macOS — never plaintext JSON.
4. **Encrypted, Replay-Protected Transport:** On WebSocket connect, client and host run a mutual challenge-response handshake and derive an ephemeral HKDF-SHA256 session key (reading OS storage once per connection). Every subsequent RPC frame is encrypted with AES-256-GCM, authenticated with HMAC-SHA256, and checked against a `+/-30s` timestamp and nonce replay window. Browser upgrades carrying an `Origin` header are rejected with HTTP 403.
5. **Human-in-the-Loop Controls:** Live target &amp; timecode bar, readiness strip (`Bridge`, `Project`, `Active Target`), secret-free `MCP Config` copy modal, lock toggle with refused-attempt counter (`lockedRefusedCount`), Activity Log, Confirm Mode for mutations, and destructive actions blocked by default.

---

## Requirements

| Dependency                                                | Windows 10 / 11                                                            | macOS                                                                      |
| :-------------------------------------------------------- | :------------------------------------------------------------------------- | :------------------------------------------------------------------------- |
| **Node.js**                                               | `>= 20.0.0` (tested on 22 and 24)                                          | `>= 20.0.0` (tested on 22 and 24)                                          |
| **pnpm**                                                  | `11.21.0`                                                                  | `11.21.0`                                                                  |
| **Adobe host**                                            | Premiere Pro / After Effects 2024+ (tested on 2025; UXP requires PR 25.6+) | Premiere Pro / After Effects 2024+ (tested on 2025; UXP requires PR 25.6+) |
| **FFmpeg &amp; FFprobe** _(optional, for media/QA tools)_ | `winget install Gyan.FFmpeg` (or manual install)                           | `brew install ffmpeg`                                                      |
| **faster-whisper** _(optional, for `media_transcribe`)_   | `pip install faster-whisper`                                               | `pip install faster-whisper`                                               |

Core packages use pure JavaScript and TypeScript with no `node-gyp` native addons.

---

## Quick Start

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

Register globally for Antigravity, Claude Code, and Codex when you want Shanying available across all workspaces:

```bash
node tools/installer/dist/cli.js setup --scope user --clients antigravity,claude,codex --client-id antigravity
```

Pass `--skip-skills` if you do not want skills copied into the selected scope. Existing MCP configs are backed up to `.bak` before merging.

### 3. Pair with Premiere Pro or After Effects

1. Restart Premiere Pro or After Effects after `setup` enables CSXS debug mode.
2. Open `Window > Extensions > Shanying — Premiere Pro` or `Window > Extensions > Shanying — After Effects`.
3. Open the **Security** tab, enter the same client ID passed to `setup`, and click **Start Pairing**.
4. Redeem the pairing bundle and verify the loopback connection:

```bash
node tools/installer/dist/cli.js pair --key "pulse-pair-v1.<bundle>" --pin "<6-digit-pin>" --verify
```

### 4. Verify installation status

```bash
node tools/installer/dist/cli.js doctor --json
node tools/installer/dist/cli.js diagnostics --json
```

`doctor` is read-only. It checks Node.js, Adobe installs, deployed CEP folders, pure-Node CEP XMLDSig signatures (passing without `CSXS` debug mode when signed bundles verify), `CSXS` debug flags when unsigned, `ffmpeg`/`ffprobe`, paired client IDs (without reading secret bytes), live loopback discovery files, and MCP config entries. `setup` tracks deployed CEP bundle metadata (`version`, `contentSha256`, `signed` status) in an external `installed-cep-hash.json` store (keeping `META-INF/signatures.xml` intact) with semver downgrade protection. `diagnostics` wraps `doctor` with allowlisted environment metadata into a strictly redacted support bundle.

---

## Prebuilt Release Artifacts (v1.5.0)

Version tags (`v*`) run `.github/workflows/release.yml` (full 3-OS CI verification gate, CEP signing + pure-Node XMLDSig verification, deterministic artifact packing, and isolated consumer MCP smoke testing) to publish verified release assets with `SHA256SUMS.txt`:

- **Signed CEP bundles:** `pulse-premiere-cep-v<version>.zip` / `.zxp` and `pulse-ae-cep-v<version>.zip` / `.zxp` (`scripts/sign-cep.mjs`, `scripts/verify-cep-signature.mjs`).
- **Zero-UDT Premiere Pro UXP package:** `pulse-premiere-uxp-v<version>.ccx` (deterministic pure-Node ZIP built via `scripts/build-uxp-ccx.mjs`, installable via Adobe UPIA without UXP Developer Tool).
- **Standalone MCP bundles:** `pulse-premiere-mcp-v<version>.mcpb` and `pulse-ae-mcp-v<version>.mcpb` (`scripts/package-release-artifacts.mjs`).
- **Consumer smoke check:** `node scripts/smoke-consumer.mjs --json` validates packed `.tgz` tarball hygiene and runs live `StdioClientTransport` MCP handshakes against `@pulse/ae-mcp` (28 tools) and `@pulse/premiere-mcp` (33 tools) on isolated endpoints.

---

## Workspace Layout

| Package                      | Path                             | Purpose                                                                                                                                                                                                                                                   |
| :--------------------------- | :------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@pulse/protocol`            | `packages/protocol`              | JSON-RPC 2.0 schemas, error codes, host capability types, and `HostAdapter` interface                                                                                                                                                                     |
| `@pulse/security`            | `packages/security`              | Pairing bundles, AES-256-GCM + HMAC WebSocket transport, replay guard, approval gate, DPAPI and Keychain stores                                                                                                                                           |
| `@pulse/media-engine`        | `packages/media-engine`          | FFmpeg/FFprobe runner (`-protocol_whitelist file,pipe`), input triage, fail-closed audio/mix preflight, single-pass `signalstats`/`tblend` clip QA, multi-`-ss` batch keyframe capture, silence/beat/scene/loudness analysis, PNG compositing, SFX search |
| `@pulse/skill-manager`       | `packages/skill-manager`         | Project-scoped skill catalog (`.agents/skills/pulse-*`, 5 first-party skills) and deterministic project/video style extractors                                                                                                                            |
| `@pulse/panel-ui`            | `packages/panel-ui`              | React 19 CEP panel UI (`LiveContextBar`, readiness strip, `MCP Config` modal, lock refusal counter, Activity Log, Plugin Catalog, Security, `CSEvent` IPC)                                                                                                |
| `@pulse/premiere-cep-plugin` | `apps/pulse-premiere/cep-plugin` | Premiere Pro 3-extension CEP 12 bundle (`keepalive` + `panel` + `approval`), ES3 ExtendScript host, `.mogrt`/LUT/QE scanner, `_Pulse_Backups`, capture                                                                                                    |
| `@pulse/premiere-uxp-plugin` | `apps/pulse-premiere/uxp-plugin` | Premiere Pro 25.6+ UXP v5 plugin, `PremiereUxpHostAdapter`, and `PulseUxpBridge` loopback sidecar (parallel runtime alongside CEP)                                                                                                                        |
| `@pulse/premiere-mcp`        | `apps/pulse-premiere/mcp-server` | `stdio` MCP server exposing 33 tools (25 Premiere Pro + 8 Media/SFX) and `pulse://premiere/live-context`                                                                                                                                                  |
| `@pulse/ae-cep-plugin`       | `apps/pulse-ae/cep-plugin`       | After Effects 3-extension CEP 12 bundle (`keepalive` + `panel` + `approval`), ES3 ExtendScript host, 14-check motion proofing, `aerender` capture                                                                                                         |
| `@pulse/ae-mcp`              | `apps/pulse-ae/mcp-server`       | `stdio` MCP server exposing 28 After Effects tools and `pulse://ae/live-context`                                                                                                                                                                          |
| `@pulse/cli`                 | `tools/installer`                | Cross-platform CLI (`setup`, `pair`, `doctor`, `diagnostics`, `uxp-bridge`, `skills list`, `skills install`), pure-Node CEP XMLDSig verifier, external `installed-cep-hash.json` store, and UPIA `.ccx` installer                                         |

---

## Development Commands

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

Shanying (闪影) is a personal, solo-developed project published for reference and personal use. Unsolicited external pull requests are not accepted.

## License

Shanying Source-Available License (personal, non-commercial use only). See [LICENSE](LICENSE).
