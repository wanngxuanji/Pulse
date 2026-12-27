<p align="center">
  <img src="docs/brand/pulse-mark-trimmed.png" alt="Pulse Logo" width="120" />
</p>

# Pulse

**Pulse** is a local-first AI MCP plugin suite for **Adobe Premiere Pro 2025** and **Adobe After Effects 2025** (built for Windows 11 with a cross-platform architecture ready for macOS).

It connects local AI coding agents (Claude Code, Antigravity, Codex) to live Adobe hosts with visual frame inspection, real installed effect/plugin introspection, authenticated loopback communication, out-of-process media intelligence, and an in-app dark-studio action log.

---

## Architecture Summary

Pulse is organized as a strict TypeScript monorepo (`pnpm` + Turborepo) across four layers:

1. **Protocol & Security (`packages/protocol`, `packages/security`)**
   - Typed JSON-RPC 2.0 contracts, error codes, action-log schemas, and pluggable `HostAdapter` interface.
   - One-time encrypted key pairing, app-layer AES-256-GCM + HMAC-SHA256 loopback WebSocket transport (`127.0.0.1`), `Origin`-header CSWSH rejection, timestamp/nonce replay protection, and Windows DPAPI credential storage.
2. **Media & Skill Services (`packages/media-engine`, `packages/skill-manager`)**
   - Out-of-process FFmpeg probing, local Whisper/VAD silence & beat detection, and license-aware SFX search.
   - Project-local Agent Skills installer (`pulse skills install`) and optional project/reference learning tools.
3. **Adobe CEP 12 Panels & MCP Servers (`packages/panel-ui`, `apps/pulse-ae`, `apps/pulse-premiere`)**
   - Shared React dark-studio CEP panel UI with live Action Log, pairing wizard, effect catalog, and approval controls.
   - Dedicated `stdio` MCP servers (`@pulse/ae-mcp`, `@pulse/premiere-mcp`) communicating with ES3-compiled ExtendScript host adapters.
4. **CLI & Tooling (`tools/installer`)**
   - One-command setup (`pulse setup`, `pulse pair`, `pulse doctor`) without polluting global agent directories.

---

## Key Documentation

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

# Run ESLint across the workspace
pnpm lint

# Run strict TypeScript typechecking
pnpm typecheck

# Build all workspace packages
pnpm build

# Run unit and contract tests
pnpm test

# Check formatting with Prettier
pnpm format:check
```
