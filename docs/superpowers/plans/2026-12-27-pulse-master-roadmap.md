# Pulse — Master Development Roadmap (Scratch to Master)

- **Spec:** [2026-12-27-pulse-architecture-design.md](file:///d:/Code%20Project/Pulse/docs/superpowers/specs/2026-12-27-pulse-architecture-design.md)
- **Repository:** `https://github.com/wanngxuanji/Pulse` (Private during development)
- **Approved Brand Mark:** Concept 3 — *Dual-Track Bridge* ([pulse-logo-master.jpg](file:///d:/Code%20Project/Pulse/docs/brand/pulse-logo-master.jpg), [pulse-logo.png](file:///d:/Code%20Project/Pulse/docs/brand/pulse-logo.png), [pulse-logo-transparent.png](file:///d:/Code%20Project/Pulse/docs/brand/pulse-logo-transparent.png), [pulse-mark-trimmed.png](file:///d:/Code%20Project/Pulse/docs/brand/pulse-mark-trimmed.png))
- **M0 Execution Mode:** `Subagent-driven` (`superpowers:subagent-driven-development`) — **Standby** (waiting for user's go-ahead once weekly quota resets)
- **Baseline Environment:** Windows 11 · Node.js 24 (`>=20` supported) · `pnpm` 11 · Adobe Premiere Pro 2025 & After Effects 2025

---

## 1. Dev-Team Workflow & Branching Discipline

1. **Branching:** `main` is always green and deployable. Every milestone executes on a milestone/feature branch (e.g., `feat/m0-foundation-security`, `feat/m1-pulse-ae`, `feat/m2-media-premiere`) merged back to `main` via clean commits after full CI + verification.
2. **Commits:** Conventional Commits (`feat:`, `fix:`, `chore:`, `test:`, `docs:`, `refactor:`).
3. **Quality Gates (required before merging any milestone):**
   - `pnpm lint` (ESLint flat config, zero errors)
   - `pnpm typecheck` (`tsc --noEmit` strict across all workspaces)
   - `pnpm test` (Vitest unit + contract/mock-host suites, 100% pass)
   - `pnpm build` (Turborepo cached build including CEP ES3 bundles where applicable)
   - Real Adobe smoke checklist on Windows 11 (for M1, M2, M3, M4)
4. **Milestone-Scoped Plans:** Because Pulse spans five distinct subsystems, each milestone gets its own detailed, TDD-grade implementation plan right before execution so every plan reflects the real code on disk rather than stale assumptions.

---

## 2. Milestone Breakdown (M0 → M5)

| Milestone | Subsystem Focus | Detailed Implementation Plan | Exit Criteria |
| :--- | :--- | :--- | :--- |
| **M0 · Foundation, Protocol & Security** | Monorepo (`pnpm` + Turbo + CI), `@pulse/protocol`, `@pulse/security` (encrypted pairing, AES-256-GCM + HMAC loopback transport, Win11 DPAPI store, FIFO multi-agent panel WS server & client). | [2026-12-27-m0-foundation-protocol-security.md](file:///d:/Code%20Project/Pulse/docs/superpowers/plans/2026-12-27-m0-foundation-protocol-security.md) *(Ready)* | CI green; full contract suite proves pairing, encrypted RPC, replay/bad-Origin rejection, per-agent revocation, and concurrent multi-agent FIFO serialization. |
| **M1 · Shared Panel UI & `pulse-ae` End-to-End** | `@pulse/panel-ui` (React 19 dark studio panel, Live Action Log, Pairing Wizard, Plugin Browser, Confirm Mode) + `apps/pulse-ae` (CEP 12 plugin, TS→ES3 `AeHostAdapter`, `@pulse/ae-mcp` with project/comp/layer/effect/keyframe/expression/vision tools). | `docs/superpowers/plans/<date>-m1-panel-ui-and-pulse-ae.md` *(Authored after M0)* | AE 2025 on Win 11 boots Pulse panel → AI inspects all installed AE effects/plugins, builds an animated comp, captures a preview frame for visual verification, and streams every step with atomic `UndoGroup` in the Action Log. |
| **M2 · Media/SFX Engine & `pulse-premiere` End-to-End** | `@pulse/media-engine` (FFmpeg probe, local Whisper/VAD silence detection, beat detection, license-aware CC0/local/Freesound SFX engine) + `apps/pulse-premiere` (CEP 12 plugin, TS→ES3 `PremiereHostAdapter` with `_Pulse_Backups` sequence snapshots, `@pulse/premiere-mcp`). | `docs/superpowers/plans/<date>-m2-media-engine-and-pulse-premiere.md` *(Authored after M1)* | PR 2025 on Win 11 → AI reads raw footage, auto-cuts silences with snapshot rollback, imports matching SFX onto the beat, applies effects/color, captures playhead frame, and logs every action in the PR panel. |
| **M3 · CLI Installer, Skill Manager & Learning Modes** | `tools/installer` (`pulse setup`, `pulse pair`, `pulse doctor`, PowerShell/`winget` bootstrap, CSXS registry debug flags, MCP auto-config for Claude Code/Antigravity/Codex), `@pulse/skill-manager` + Pulse-native PR/AE skills, optional `extract_project_style` & `extract_reference_breakdown` tools. | `docs/superpowers/plans/<date>-m3-installer-skills-learning.md` *(Authored after M2)* | Fresh Win 11 machine installs Pulse in one CLI command, pairs per-agent keys, installs local skills cleanly (zero global pollution), and passes `pulse doctor` for both PR 2025 & AE 2025. |
| **M4 · Community Hardening & v1.0 Master Release** | macOS Keychain & CEP path adapters, security audit & threat-model verification, contributor guides/PR templates, end-to-end sample workflows, Changesets release automation, public open-source readiness. | `docs/superpowers/plans/<date>-m4-community-hardening-release.md` *(Authored after M3)* | Zero critical/high security findings; external developer clones, builds, tests, and installs cleanly from `README.md` alone; repo ready to flip public at v1.0.0. |
| **M5 · Future Expansion (Post-v1)** | Premiere Pro **UXP `HostAdapter`** (for PR 2026+) and optional **Native C++ Companion** module (deep PR third-party effect params & ultra-fast GPU frame readback). | Authored post-v1 | Drops in behind existing `HostAdapter` contract with zero breaking changes to MCP servers, security, UI, or skills. |

---

## 3. Immediate Next Step

Execute **M0** using [2026-12-27-m0-foundation-protocol-security.md](file:///d:/Code%20Project/Pulse/docs/superpowers/plans/2026-12-27-m0-foundation-protocol-security.md).
