<p align="center">
  <img src="docs/brand/pulse-mark-trimmed.png" alt="Pulse Logo" width="120" />
</p>

# Pulse

**Pulse** is a local-first AI MCP plugin suite for **Adobe Premiere Pro 2025** and **Adobe After Effects 2025** on **Windows 11** and **macOS**.

It connects local AI coding agents (Claude Code, Antigravity, Codex) to live Adobe hosts with visual frame, contact-sheet, and short-clip video inspection, live panel context streaming, real installed effect/plugin/MOGRT/LUT introspection, authenticated loopback communication (Windows DPAPI & macOS Keychain), out-of-process media intelligence, deterministic project/reference learning, and an unslopped dark-graphite in-app action log.

---

## Current Status — v1.0.0 Ready

- **M0 (Foundation, Protocol & Security):** Completed & merged to `main`
- **M1 (Shared Panel UI & `pulse-ae`):** Completed & merged to `main`
- **M2 (Media/SFX Engine & `pulse-premiere`):** Completed & merged to `main`
- **M3 (Realtime Co-Editor, Pro Motion, CLI Installer & Skills):** Completed & merged to `main`
- **M4 (Video Vision, Live Panel Context, macOS Support, Security Audit & v1.0.0 Release Readiness):** Completed & verified across all **10 workspace packages** (**31 Premiere MCP tools** = 23 Premiere + 8 Media/SFX, **20 After Effects MCP tools**, `LiveContextBar` + non-blocking live context polling, `premiere_capture_clip` & `ae_capture_clip` video vision with filmstrip fallback, silent `_Pulse_Backups` checkpoint pruning, macOS Keychain & CEP parity, 6-boundary threat-model audit suite, `windows-latest` / `ubuntu-latest` / `macos-latest` CI matrix, Changesets, and v1.0.0 release guide)

---

## Architecture & Workspace Packages (10)

Pulse is organized as a strict TypeScript monorepo (`pnpm` + Turborepo, zero `node-gyp` native addons) across four layers:

1. **Protocol & Security**
   - `@pulse/protocol` (`packages/protocol`) — Typed JSON-RPC 2.0 contracts, error codes, action-log schemas, Premiere/AE/Media/Skills/LiveContext/CaptureClip schemas, and pluggable `HostAdapter` interface.
   - `@pulse/security` (`packages/security`) — One-time encrypted pairing bundles (`pulse-pair-v1.*`), app-layer AES-256-GCM + HMAC-SHA256 loopback WebSocket transport (`127.0.0.1`), `Origin`-header CSWSH rejection, `±30s` timestamp/nonce replay protection, Confirm Mode & destructive-tier gate, Windows DPAPI (`WindowsDpapiSecretStore`), macOS Keychain (`MacOsKeychainSecretStore`), and the 6-boundary threat-model audit suite.
2. **Media & Skill Services**
   - `@pulse/media-engine` (`packages/media-engine`) — Out-of-process FFmpeg/FFprobe probing (`-protocol_whitelist file,pipe`), silence/beat/scene/loudness/black-frame analysis, optional `faster-whisper` transcription, pure-JS PNG alpha compositing, and license-aware local/CC0/Freesound SFX search.
   - `@pulse/skill-manager` (`packages/skill-manager`) — Project-scoped Agent Skills catalog/installer (**69** MIT/Apache-2.0 skills in `.agents/skills/` including **4** MIT-licensed `pulse-*` skills, refusing `docs/reference-skills/` and blocking symlink escapes) plus deterministic `extractPremiereProjectStyle`, `extractAeProjectStyle`, and `extractReferenceBreakdown` extractors (zero external LLM API keys).
3. **Adobe CEP 12 Panels & MCP Servers**
   - `@pulse/panel-ui` (`packages/panel-ui`) — Shared React 19 dark-graphite CEP panel UI with `LiveContextBar` (sequence/comp name, `tabular-nums` timecode, selection summary, `Refresh` + `Snapshot`/`Undo` quick actions), Live Action Log, Pairing Wizard, Effect Catalog, and Confirm Mode approval controls.
   - `@pulse/premiere-cep-plugin` (`apps/pulse-premiere/cep-plugin`) — Premiere Pro 2025 CEP 12 panel & ES3 ExtendScript host adapter (in-place active-sequence editing with silent `_Pulse_Backups` pruning, live context polling, QE effects/transitions + `.mogrt`/LUT/`.prfpset` scanner, clip effect inspection, MOGRT placement, atomic batch execution, linear dB audio scaling, frame capture, and `premiere_capture_clip` MP4 + filmstrip fallback).
   - `@pulse/premiere-mcp` (`apps/pulse-premiere/mcp-server`) — Dedicated `stdio` MCP server exposing **31 tools** (**23** Premiere Pro bridge tools + **8** local Media/SFX Engine tools).
   - `@pulse/ae-cep-plugin` (`apps/pulse-ae/cep-plugin`) — After Effects 2025 CEP 12 panel & ES3 ExtendScript host adapter (live context polling, pro motion primitives, kinetic text animators, masks/mattes, spring/bounce easing, `.ffx` presets & effect rollback, atomic batch execution with `reviewMotion`, multi-frame contact sheets, and `ae_capture_clip` via `aerender` with software fallback + PNG filmstrip fallback).
   - `@pulse/ae-mcp` (`apps/pulse-ae/mcp-server`) — Dedicated `stdio` MCP server exposing **20 tools** for After Effects 2025.
4. **CLI & Tooling**
   - `@pulse/cli` (`tools/installer`) — Cross-platform (Windows 11 & macOS) `pulse setup`, `pulse pair`, `pulse doctor`, and `pulse skills list|install` with project-scoped defaults, symlink containment guards, CSXS debug-mode setup, and atomic `.bak` MCP config merging for Claude Code, Antigravity, and Codex.

---

## CLI Quick Start

After building the workspace (`pnpm install && pnpm build`), run the Pulse CLI (`node tools/installer/dist/cli.js <cmd>` or `pnpm --filter @pulse/cli exec node dist/cli.js <cmd>`):

```bash
# Preview CEP deployment, MCP config merges, and project-local skill installation
node tools/installer/dist/cli.js setup --dry-run

# Default project-scoped setup (Windows 11 & macOS CEP deploy, CSXS debug flags, project MCP configs, skills)
node tools/installer/dist/cli.js setup --client-id claude-code

# Opt-in user-global MCP registration across Antigravity, Claude Code, and Codex
node tools/installer/dist/cli.js setup --scope user --clients antigravity,claude,codex --client-id claude-code

# Pair an agent client using the key + 6-digit PIN generated in the Pulse Adobe panel
node tools/installer/dist/cli.js pair --key "pulse-pair-v1.<redacted-bundle>" --pin "<6-digit-pin>" --verify

# Run read-only environment & integration diagnostics (machine-readable JSON)
node tools/installer/dist/cli.js doctor --json

# List or install Pulse skills into project scope (or pass --scope user explicitly)
node tools/installer/dist/cli.js skills list
node tools/installer/dist/cli.js skills install --targets claude,antigravity,codex
```

See the [v1.0.0 Release & Security Audit Guide](docs/guides/v1-release-and-security-audit.md) and [M3 CLI, Co-Editor, Pro Motion & Learning Guide](docs/guides/m3-cli-and-coeditor-guide.md) for Windows 11 + macOS onboarding, full flag tables, and end-to-end workflows.

---

## Key Documentation

- [v1.0.0 Release & Security Audit Guide](docs/guides/v1-release-and-security-audit.md)
- [Security Policy & Threat Model](SECURITY.md)
- [M3 CLI, Co-Editor, Pro Motion & Learning Guide](docs/guides/m3-cli-and-coeditor-guide.md)
- [Premiere Pro 2025 Windows 11 Smoke Checklist](docs/guides/premiere-2025-smoke-checklist.md)
- [After Effects 2025 Windows 11 Smoke Checklist](docs/guides/ae-2025-smoke-checklist.md)
- [Architecture & Product Design Spec](docs/superpowers/specs/2026-12-27-pulse-architecture-design.md)
- [Master Development Roadmap](docs/superpowers/plans/2026-12-27-pulse-master-roadmap.md)
- [Local Video Editing & Motion Skills Catalog](docs/skills-catalog.md)
- [Contributing Guide](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

---

## Development Setup

### Prerequisites

- **Node.js** `>=20.0.0` (CI runs Node 22; baseline tested on Node 24)
- **pnpm** `11.21.0` (`corepack enable` or standalone pnpm)
- Zero native C++ (`node-gyp`) dependencies required in core packages

### Commands

```bash
# Install workspace dependencies
pnpm install

# Build all 10 workspace packages
pnpm build

# Run strict TypeScript typechecking
pnpm typecheck

# Run ESLint across the workspace
pnpm lint

# Check formatting with Prettier
pnpm format:check

# Run unit, contract, and threat-model audit tests across all 10 packages
pnpm test
```
