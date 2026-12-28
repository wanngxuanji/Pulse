<p align="center">
  <img src="docs/brand/pulse-mark-trimmed.png" alt="Pulse Logo" width="120" />
</p>

# Pulse

**Pulse** is a local-first AI MCP plugin suite for **Adobe Premiere Pro 2025** and **Adobe After Effects 2025** (built for Windows 11 with a cross-platform architecture ready for macOS).

It connects local AI coding agents (Claude Code, Antigravity, Codex) to live Adobe hosts with visual frame & contact-sheet inspection, real installed effect/plugin/MOGRT/LUT introspection, authenticated loopback communication, out-of-process media intelligence, deterministic project/reference learning, and an in-app dark-studio action log.

---

## Current Status

- **M0 (Foundation, Protocol & Security):** Completed & merged to `main`
- **M1 (Shared Panel UI & `pulse-ae`):** Completed & merged to `main`
- **M2 (Media/SFX Engine & `pulse-premiere`):** Completed & merged to `main`
- **M3 (Realtime Co-Editor, Pro Motion, CLI Installer & Skills):** Implemented & verified on `feat/m3-coeditor-pro-motion-cli-skills` across all **10 workspace packages** (**30 Premiere MCP tools** + **18 After Effects MCP tools** + **4 MIT-licensed Pulse-native skills** + `@pulse/cli`)

---

## Architecture & Workspace Packages (10)

Pulse is organized as a strict TypeScript monorepo (`pnpm` + Turborepo) across four layers:

1. **Protocol & Security**
   - `@pulse/protocol` (`packages/protocol`) — Typed JSON-RPC 2.0 contracts, error codes, action-log schemas, M3 Premiere/AE/Skills schemas, and pluggable `HostAdapter` interface.
   - `@pulse/security` (`packages/security`) — One-time encrypted pairing bundles (`pulse-pair-v1.*`), app-layer AES-256-GCM + HMAC-SHA256 loopback WebSocket transport (`127.0.0.1`), `Origin`-header CSWSH rejection, timestamp/nonce replay protection, and Windows DPAPI credential storage.
2. **Media & Skill Services**
   - `@pulse/media-engine` (`packages/media-engine`) — Out-of-process FFmpeg/FFprobe probing, silence/beat/scene/loudness analysis, optional `faster-whisper` transcription, and license-aware local/CC0/Freesound SFX search.
   - `@pulse/skill-manager` (`packages/skill-manager`) — Project-scoped Agent Skills catalog/installer (refusing `docs/reference-skills/` and blocking symlink escapes) plus deterministic `extractPremiereProjectStyle`, `extractAeProjectStyle`, and `extractReferenceBreakdown` extractors (zero external LLM API keys).
3. **Adobe CEP 12 Panels & MCP Servers**
   - `@pulse/panel-ui` (`packages/panel-ui`) — Shared React 19 dark-studio CEP panel UI with Live Action Log, Pairing Wizard, Effect Catalog, and Confirm Mode approval controls.
   - `@pulse/premiere-cep-plugin` (`apps/pulse-premiere/cep-plugin`) — Premiere Pro 2025 CEP 12 panel & ES3 ExtendScript host adapter (live co-editor context, QE effects/transitions + `.mogrt`/LUT/`.prfpset` scanner, clip effect inspection, MOGRT placement, atomic batch execution, linear dB audio scaling, and frame capture).
   - `@pulse/premiere-mcp` (`apps/pulse-premiere/mcp-server`) — Dedicated `stdio` MCP server exposing **30 tools** (22 Premiere Pro bridge tools + 8 local Media/SFX Engine tools).
   - `@pulse/ae-cep-plugin` (`apps/pulse-ae/cep-plugin`) — After Effects 2025 CEP 12 panel & ES3 ExtendScript host adapter (pro motion primitives, kinetic text animators, masks/mattes, spring/bounce easing, `.ffx` presets & effect rollback, atomic batch execution with `reviewMotion`, and multi-frame contact sheets).
   - `@pulse/ae-mcp` (`apps/pulse-ae/mcp-server`) — Dedicated `stdio` MCP server exposing **18 tools** for After Effects 2025.
4. **CLI & Tooling**
   - `@pulse/cli` (`tools/installer`) — One-command `pulse setup`, `pulse pair`, `pulse doctor`, and `pulse skills list|install` with project-scoped defaults and atomic `.bak` MCP config merging for Claude Code, Antigravity, and Codex.

---

## CLI Quick Start

After building the workspace (`pnpm install && pnpm build`), run the Pulse CLI:

```bash
# Preview CEP deployment, MCP config merges, and project-local skill installation
node tools/installer/dist/cli.js setup --dry-run

# Deploy CEP bundles, enable Windows CSXS debug flags, merge project MCP configs, and install skills
node tools/installer/dist/cli.js setup --client-id claude-code

# Pair an agent client using the key + 6-digit PIN generated in the Pulse Adobe panel
node tools/installer/dist/cli.js pair --key "pulse-pair-v1.<redacted-bundle>" --pin "<6-digit-pin>" --verify

# Run read-only environment & integration diagnostics (machine-readable JSON)
node tools/installer/dist/cli.js doctor --json

# List or install Pulse skills into project scope (or pass --scope user explicitly)
node tools/installer/dist/cli.js skills list
node tools/installer/dist/cli.js skills install --targets claude,antigravity,codex
```

See the [M3 CLI, Co-Editor, Pro Motion & Learning Guide](docs/guides/m3-cli-and-coeditor-guide.md) for full flag tables and end-to-end workflows.

---

## Key Documentation

- [M3 CLI, Co-Editor, Pro Motion & Learning Guide](docs/guides/m3-cli-and-coeditor-guide.md)
- [Premiere Pro 2025 Windows 11 Smoke Checklist](docs/guides/premiere-2025-smoke-checklist.md)
- [After Effects 2025 Windows 11 Smoke Checklist](docs/guides/ae-2025-smoke-checklist.md)
- [Architecture & Product Design Spec](docs/superpowers/specs/2026-12-27-pulse-architecture-design.md)
- [Master Development Roadmap](docs/superpowers/plans/2026-12-27-pulse-master-roadmap.md)
- [Local Video Editing & Motion Skills Catalog](docs/skills-catalog.md)
- [Contributing Guide](CONTRIBUTING.md)

---

## Development Setup

### Prerequisites

- **Node.js** `>=20.0.0` (baseline tested on Node 24)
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

# Run unit and contract tests across all packages
pnpm test
```
