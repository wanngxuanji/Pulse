# Pulse — Architecture & Product Design Specification

- **Date:** 2026-12-27
- **Status:** Approved (2026-12-27)
- **Repository:** `Pulse` (Private during development; designed for future open-source community release)
- **Target v1 Platform:** Windows 11 · Adobe Premiere Pro 2025 (v25.x) · Adobe After Effects 2025 (v25.x) _(cross-platform architecture ready for macOS)_

---

## 1. Intent & Why

Modern AI coding agents (Claude Code, Antigravity, Codex) are increasingly capable of planning edits, writing motion scripts, and orchestrating complex workflows—but when connected to Adobe Premiere Pro and After Effects today, they hit four critical walls:

1. **Blind execution:** The AI cannot see the frames it just edited, leading to broken layouts, off-beat cuts, or misaligned animations.
2. **No awareness of installed tools:** The AI guesses effect names instead of inspecting the real built-in and third-party effects/plugins installed on the editor's machine.
3. **Brittle, high-friction setup:** Editors must manually stitch together ad-hoc scripts, insecure local ports, and fragile prompt setups every time they open a project.
4. **Lack of real editing craft & visibility:** Without reusable editing skills (pacing, silence removal, color grading, sound design, motion doctrine) and a visible action log inside the Adobe UI, editors cannot trust or steer what the AI is doing.

**Pulse** solves this by delivering two dedicated, production-grade MCP plugin suites—**Pulse Premiere** and **Pulse After Effects**—backed by a shared local security gateway, an out-of-process media intelligence & SFX engine, a unified modern dark-studio panel UI with live action logging, and a local-first Agent Skills ecosystem installable across Claude Code, Antigravity, and Codex.

Pulse is built first for the author and their editing team, with engineering standards, licensing hygiene, and packaging designed from day one to grow into a public open-source community project.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals

- **Two dedicated Adobe plugins & MCP servers:**
  - `pulse-premiere` (CEP 12 panel hosting a local authenticated WebSocket server + dedicated Premiere Pro `stdio` MCP server) tailored to timelines, sequences, bins, cuts, audio mixing, color/LUTs, and markers.
  - `pulse-ae` (CEP 12 panel hosting a local authenticated WebSocket server + dedicated After Effects `stdio` MCP server) tailored to compositions, layers, property trees, keyframes, easing, expressions, MOGRTs, and render queues.
- **Visual feedback ("AI sees what it builds"):** On-demand frame capture at playhead or specified timestamps, compressed/resized cleanly for multimodal LLM inspection without freezing the Adobe UI.
- **Real effect & plugin introspection:** Discover installed effects/plugins on the host machine (including third-party plugins) and inspect editable parameters within each host API's real capabilities.
- **Install once, connect securely:** One-time encrypted key pairing between local MCP server and Adobe panel; credentials stored securely in the OS keychain/credential store. Afterward, opening PR or AE automatically restores the authenticated channel so the user simply tells their AI agent to check and edit.
- **Out-of-process Media Intelligence & SFX:** Analyze raw footage (probe metadata, transcribe speech, detect silence/pauses, detect audio beats), compute cut plans, and search/download royalty-free SFX from online sources—running outside Adobe so PR/AE stay responsive, then pushing clean edits/assets into the active project.
- **Modern in-app Panel UI & Live Action Log:** Clean React dark-studio panel inside both PR and AE showing security/pairing status, installed effect catalog, real-time action log (tool name, arguments summary, duration, status, undo link), and optional approval controls for destructive actions.
- **Agent-native Skill ecosystem + optional learning:** Curated project-local `SKILL.md` library (65 vetted, tool-agnostic MIT/Apache-2.0 video/motion craft skills in `.agents/skills/` + clean-room Pulse-native PR/AE skills, while 13 third-party Adobe-bridge reference skills live separately in `docs/reference-skills/` so they never conflict with Pulse tools or introduce CC-BY-SA obligations). Installable via one-command CLI (`pulse skills install`) into Claude Code, Antigravity, and Codex without polluting global configs unless explicitly requested. Includes two **optional** learning workflows (deterministic extraction in Pulse + semantic authoring by the connected AI agent):
  - _Learn from Project:_ Extract reusable editing/motion telemetry from an existing PR/AE project/timeline so the agent can author a `SKILL.md` + JSON recipe.
  - _Learn from Reference Video:_ Extract shot segments, pacing, motion cues, and audio events from a sample clip so the agent can author a `VIDEO.md` + Pulse recipe.
- **Dev-team engineering discipline (scratch to master):** Strict TypeScript monorepo, automated lint/typecheck/unit/contract tests, GitHub Actions CI, Conventional Commits, semantic versioning, clean separation of concerns, and clear onboarding/contributor docs.

### Non-Goals (v1)

- Building or hosting cloud generative video models (text-to-video / image-to-video).
- Fully unattended "one-prompt-to-final-film" replacement of human editors.
- Requiring C++ SDK compilation or Adobe Creative Cloud Marketplace review to install and use v1.
- Mandatory cloud accounts or telemetry servers (Pulse is strictly local-first).

### Anti-Goals (Failure Conditions)

- **Freezing Adobe UI:** Running heavy FFmpeg, Whisper transcription, or network downloads inside ExtendScript or blocking the Adobe main thread.
- **Insecure local bridge:** Exposing an unauthenticated localhost WebSocket/HTTP port that any malicious webpage or local process can hijack to run arbitrary ExtendScript.
- **Destructive edits without safety:** Mutating After Effects comps without atomic Undo groups (`beginUndoGroup`/`endUndoGroup`), mutating Premiere timelines in batch without a non-destructive sequence snapshot in `_Pulse_Backups`, or failing to record every mutation in the visible Action Log.
- **Global config pollution:** Silently writing skills or modifying global agent folders (`~/.claude`, `~/.gemini`, `~/.codex`) without explicit user opt-in.
- **Monolithic host lock-in:** Hardcoding ExtendScript quirks directly into MCP tool handlers such that future UXP (PR 2026+) or optional native C++ modules require rewriting the stack.

---

## 3. Technical Constraints & Adobe Realities

1. **Asymmetric Adobe APIs (PR 2025 vs. AE 2025):**
   - **After Effects 2025** exposes deep project/comp/layer/effect/property/keyframe/expression access via CEP 12 + ExtendScript (`app.effects` lists all installed effects including third-party plugins; `saveFrameToPng` exports frames). AE UXP does not yet provide equivalent DOM coverage.
   - **Premiere Pro 2025** supports both CEP 12 (ExtendScript + QE DOM) and UXP. UXP is Adobe's future for PR but still lacks deep timeline/effect/third-party parameter operations needed by pro editors. Conversely, PR ExtendScript has narrower third-party effect parameter inspection than AE—Pulse must feature-detect QE DOM capabilities gracefully and report exact capability limits rather than crashing.
2. **ExtendScript ES3 runtime:** Adobe host scripts execute in an ES3 engine. All host code must be authored in strict TypeScript and compiled/bundled down to ES3-safe JavaScript with deterministic JSON serialization and zero reliance on modern runtime globals.
3. **Windows 11 + Cross-Platform Path Hygiene:** v1 targets Windows 11 (NTFS paths, registry `CSXS.11`/`CSXS.12` `PlayerDebugMode`, Windows Credential Manager / DPAPI), while abstracting OS paths, process spawning, and keychain access so macOS support requires only OS-adapter implementations.
4. **Licensing & Skill Conflict Hygiene (Decided — Option 2A):** Active skills in `.agents/skills/` are restricted to clean, tool-agnostic MIT/Apache-2.0 craft skills plus freshly written Pulse-native PR/AE skills. The 13 upstream skills targeting third-party Adobe MCP/CLI bridges (including 9 `CC-BY-SA-4.0` Premiere scripts) are isolated in `docs/reference-skills/` strictly as engineering references so agents never call competing tools and Pulse's published skill bundles remain cleanly MIT/Apache-2.0.
5. **CLI-First Distribution Baseline (Decided — Option 1A):** v1 targets developer/power-editor distribution via a one-command CLI (`pulse setup`, `pulse pair`, `pulse doctor`, plus an optional PowerShell bootstrap script using `winget`). Node.js 20+ is the baseline runtime; `pulse doctor` detects and guides/installs FFmpeg and local Whisper runtimes cleanly without requiring a heavy standalone `.exe` binary bundle in v1.

---

## 4. Architectural Approaches Considered

### Approach 1 (Selected): Modular Dual-Layer CEP Core + Dedicated MCP Servers + Pluggable HostAdapter

- **Design:** A TypeScript monorepo (`pnpm` + Turborepo) with a shared `@pulse/core` layer (security gateway, WebSocket RPC protocol, media/silence/SFX engine, shared React Panel UI, skill manager) powering two independent Adobe CEP 12 plugins (`pulse-premiere`, `pulse-ae`) and two dedicated MCP servers (`@pulse/premiere-mcp`, `@pulse/ae-mcp`). Every Adobe host call goes through a typed `HostAdapter` interface.
- **Trade-offs:** Deepest possible PR 2025 & AE 2025 capability today; single React/Tailwind UI codebase shared across both panels; zero C++ build barriers for community contributors; clean upgrade seam to plug in a PR UXP adapter (PR 2026+) or an optional Native C++ Companion (Phase 5) without rewriting MCP servers, security, UI, or skills. Requires maintaining a lightweight TS→ES3 build step for ExtendScript hosts.

### Approach 2 (Rejected for v1): Hybrid UXP (Premiere Pro) + CEP (After Effects)

- **Design:** Build Premiere Pro panel on UXP and After Effects panel on CEP.
- **Trade-offs:** Future-proofs PR runtime earlier, but cripples v1 Premiere depth (missing deep timeline/effect/third-party APIs on PR 2025) and forces maintaining two incompatible UI engines and CSS subsets (UXP CSS lacks standard web features, preventing UI component reuse with AE).

### Approach 3 (Rejected for v1): CEP Panels + Mandatory Native C++ SDK Plugins

- **Design:** Ship custom C++ AEGP and Premiere SDK binaries alongside CEP panels from day one.
- **Trade-offs:** Unlocks fastest raw GPU frame readback and deepest private plugin parameter access, but multiplies build/signing complexity across OSes and Adobe versions by 3–4×, severely slowing v1 delivery and blocking most open-source contributors. Better introduced later as an **optional** accelerator behind `HostAdapter`.

### Decision Rationale

**Approach 1** delivers the most comprehensive real-world capability immediately on Windows 11 + PR/AE 2025 while preserving an explicit architectural seam (`HostAdapter`) to adopt PR UXP and optional Native C++ acceleration in later phases without breaking any higher layer.

---

## 5. System Architecture

```mermaid
flowchart LR
    subgraph Agents["AI Clients (Local)"]
        CC["Claude Code"]
        AG["Antigravity"]
        CX["Codex / MCP Client"]
    end

    subgraph MCP["Dedicated MCP Servers (Node/TS)"]
        PMCP["@pulse/premiere-mcp"]
        AMCP["@pulse/ae-mcp"]
    end

    subgraph Core["Shared @pulse/core Services"]
        SEC["@pulse/security\nPairing Key · HMAC · OS Keychain"]
        MED["@pulse/media-engine\nFFmpeg · Whisper/VAD · Beat · SFX"]
        SKL["@pulse/skill-manager\nLocal Installer · Learn-from-Project/Video"]
    end

    subgraph PR["Adobe Premiere Pro 2025"]
        PRUI["CEP Panel (React UI + Action Log)"]
        PRAD["PremiereHostAdapter\n(CEP/ES3 → future UXP/C++)"]
    end

    subgraph AE["Adobe After Effects 2025"]
        AEUI["CEP Panel (React UI + Action Log)"]
        AEAD["AeHostAdapter\n(CEP/ES3 → future C++)"]
    end

    CC & AG & CX <-->|"MCP (stdio)"| PMCP & AMCP
    PMCP & AMCP <--> SEC
    PMCP & AMCP <--> MED
    CC & AG & CX -.->|"SKILL.md"| SKL

    PMCP <-->|"127.0.0.1 WS + AES-256-GCM/HMAC\nJSON-RPC 2.0 (Panel listens)"| PRUI
    PRUI <--> PRAD

    AMCP <-->|"127.0.0.1 WS + AES-256-GCM/HMAC\nJSON-RPC 2.0 (Panel listens)"| AEUI
    AEUI <--> AEAD
```

### 5.1 Monorepo Structure (Dev-Team Standard)

```text
Pulse/
├── .agents/skills/              # Project-local curated skills (78 upstream + future Pulse skills)
├── .github/workflows/           # CI: lint, typecheck, unit/contract tests, bundle checks
├── docs/
│   ├── skills-catalog.md        # Upstream skill attribution, commits, licenses
│   ├── superpowers/specs/       # Architecture & feature specs
│   └── guides/                  # Setup, pairing, contributor & skill authoring guides
├── packages/
│   ├── protocol/                # Zod schemas: JSON-RPC envelopes, HostAdapter contracts, ActionLog events
│   ├── security/                # Encrypted pairing, HMAC signing, nonce replay guard, OS keystore adapter
│   ├── media-engine/            # FFmpeg, Whisper/VAD silence cut, beat analysis, SFX search/download
│   ├── panel-ui/                # Shared React 19 + Tailwind dark-studio UI & Live Action Log components
│   └── skill-manager/           # Local/opt-in installer (Claude/Antigravity/Codex) + optional learn modules
├── apps/
│   ├── pulse-premiere/
│   │   ├── mcp-server/          # Dedicated Premiere Pro MCP server (@pulse/premiere-mcp)
│   │   └── cep-plugin/          # Premiere CEP 12 panel (UI + WS bridge + TS→ES3 ExtendScript host)
│   └── pulse-ae/
│       ├── mcp-server/          # Dedicated After Effects MCP server (@pulse/ae-mcp)
│       └── cep-plugin/          # After Effects CEP 12 panel (UI + WS bridge + TS→ES3 ExtendScript host)
└── tools/
    └── installer/               # `pulse setup`, `pulse pair`, `pulse doctor`, CEP deployment scripts
```

---

## 6. Core Subsystems Design

### 6.1 Process Topology, Security Gateway & One-Time Encrypted Pairing (`@pulse/security`)

To guarantee zero background daemons, safe multi-agent concurrency, and instant reconnect ("open PR/AE → ask AI to check") while blocking unauthorized local/browser access:

1. **Process Topology — CEP Panel Owns the Local Server _(Architecture Call)_:**
   - Each Adobe CEP 12 panel runs with `--enable-nodejs` and hosts a lightweight, single-threaded WebSocket server bound exclusively to `127.0.0.1` (default ports: PR `19421`, AE `19422`, written to a discovery file under `%LOCALAPPDATA%\Pulse\endpoints.json`).
   - Ephemeral `stdio` MCP server processes spawned by **Claude Code**, **Antigravity**, and **Codex** act as **WebSocket clients** connecting to the running Adobe panel.
   - **Why:** Eliminates managing/leaking a separate OS background daemon; allows multiple AI agents to connect simultaneously without `EADDRINUSE`; enables pairing inside the Adobe panel even when no AI agent is open; and lets the panel serialize incoming ExtendScript calls through a strict FIFO execution queue so concurrent agents never collide.
2. **Loopback Transport & App-Layer Encryption _(Architecture Call)_:**
   - Uses `ws://127.0.0.1` with strict handshake validation that **rejects any connection carrying a browser `Origin` header** (defeating Cross-Site WebSocket Hijacking).
   - Instead of `wss://` with a self-signed local Root CA (which forces Windows UAC Admin elevation and OS certificate warnings during install), every JSON-RPC frame is encrypted and authenticated at the application layer with **AES-256-GCM + HMAC-SHA256** using keys derived from the paired secret, plus a `{ timestamp, nonce, clientId }` replay guard (rejects messages >30s old or duplicate nonces).
3. **One-Time Per-Agent Encrypted Pairing _(Architecture Call)_:**
   - Each AI client (`claude-code`, `antigravity`, `codex`) gets its own paired `clientId` + 256-bit secret slot stored encrypted in **Windows Credential Manager / DPAPI** (macOS Keychain on macOS), never plaintext in repo files or logs.
   - User runs `pulse setup` (which can pair all detected clients smoothly) or clicks **Pair New Agent** in the PR/AE panel: the panel generates a 5-minute TTL **Pairing Key** encrypted with a 6-digit PIN (`scrypt` + `AES-256-GCM`), the CLI verifies it, and both sides persist the encrypted per-agent key.
   - Benefits: The Panel UI shows _which_ exact AI agent executed every action and lets the user revoke one agent independently without re-pairing the others.
4. **Zero-Friction Daily Flow:**
   - Opening Premiere Pro or After Effects with the Pulse panel docked immediately brings up its authenticated local server. Any connected AI agent calling `health_check` or `get_project_state` connects automatically and starts working immediately.
5. **Execution Permission Tiers & Confirm Mode _(Architecture Call)_:**
   - **Read / Inspect** (`list_effects`, `get_timeline`, `capture_frame`): always auto-allowed once paired.
   - **Mutate / Edit** (`cut_clips`, `apply_effect`, `set_keyframes`): auto-allowed by default, with a toggleable **Ask Before Mutate (Confirm Mode)** in the Panel UI. In Confirm Mode, mutating RPC calls pause synchronously in-flight while emitting MCP `notifications/progress` keepalives (default 60s timeout) until the user clicks **Approve**, **Approve All (5 min)**, or **Reject** in the panel.
   - **High-Risk / Destructive** (`delete_bin_items`, `overwrite_render`, `run_raw_script` — disabled by default): requires explicit opt-in toggle in Panel Settings.
6. **Atomic Rollback Contract Across Both Apps _(Architecture Call)_:**
   - **After Effects:** Every mutating tool wraps its ExtendScript execution in native `app.beginUndoGroup("Pulse: <action>")` / `app.endUndoGroup()`.
   - **Premiere Pro:** Because Premiere Pro ExtendScript/QE DOM lacks `beginUndoGroup`, `PremiereHostAdapter` implements **non-destructive sequence snapshotting**—automatically duplicating the active sequence into a managed `_Pulse_Backups` bin (auto-pruned to the last N snapshots, default 10) before batch/multi-cut mutations (such as silence removal), enabling a true one-click **Restore Snapshot** rollback button right inside the PR Action Log.

### 6.2 Visual Feedback ("AI Sees What It Builds")

- **Explicit & Smart Capture Tools:**
  - `ae_capture_frame({ compId?, time?, scale?: 0.5, format?: "jpeg"|"png", quality?: 80 })`
  - `pr_capture_frame({ sequenceId?, time?, scale?: 0.5, format?: "jpeg"|"png" })`
  - `capture_contact_sheet({ timestamps[] })` — captures multiple beats (before/after edit, or key moments across a sequence) and stitches a compact labeled grid via Sharp/FFmpeg inside `@pulse/media-engine` to minimize LLM token cost.
- **Anti-Freeze Safeguards:**
  - Defaults to `scale: 0.5` (720p-class preview) and JPEG quality 80 for fast iteration, with `full` resolution available on demand.
  - Strictly bounded capture timeout (default 15s, configurable) + single-flight queue so rapid AI requests never pile up render locks.
  - Temp captures written to an auto-pruned session cache directory and returned as MCP image content blocks (plus local path metadata).

### 6.3 Effect & Plugin Introspection

- **After Effects (`pulse-ae`):**
  - Queries `app.effects` to produce a complete machine-local catalog (`displayName`, `matchName`, `category`, `version`, `isThirdParty` heuristic) cached with a manual **Rescan Plugins** button in the panel UI.
  - Supports inspecting full `PropertyGroup` trees on any applied effect (types, min/max ranges, current values, keyframe/expression status) and mutating properties by `matchName` (language-independent across English/localized Adobe UIs).
- **Premiere Pro (`pulse-premiere`):**
  - Scans built-in and third-party video/audio effects and transitions available via ExtendScript/QE DOM, plus inspects active clips' component trees (`components[i].displayName`, `matchName`, `properties[]`).
  - Explicitly surfaces a capability map (`canEnumerateAllInstalled`, `canMutateProperty`) so the AI knows when an effect parameter is directly scriptable vs. when a preset/MOGRT or guided manual step is safer.

### 6.4 Out-of-Process Media Intelligence & SFX Engine (`@pulse/media-engine`)

Runs entirely in Node/local CLI binaries—never inside Adobe's JS thread—and is embedded directly inside the **two** dedicated MCP servers _(Architecture Call: no 3rd MCP server to configure)_: `@pulse/premiere-mcp` exposes the full footage/silence/beat/SFX toolset (`pr_media_*`, `pr_sfx_*`), while `@pulse/ae-mcp` exposes lightweight shared helpers (`ae_media_probe`, `ae_sfx_search_import`, `ae_capture_contact_sheet`) so either plugin works completely standalone if installed alone.

- **Source Reading & Analysis:**
  - `media_probe`: Resolution, FPS, codec, color space, audio channels, loudness (LUFS) via `ffprobe`/`ffmpeg`.
  - `media_transcribe`: Local speech-to-text with word-level timestamps (pluggable local Whisper backend: `faster-whisper` / `whisper.cpp`, zero cloud required).
  - `media_detect_silences`: Energy + VAD-based pause detection returning exact cut intervals with configurable padding/breath margins, ready to apply as Premiere snapshot-backed cuts or AE layer trims.
  - `media_detect_beats`: Audio onset/BPM detection returning beat timestamps for marker placement and beat-synced editing.
- **Online SFX Search & Safe Import _(Architecture Call)_:**
  - Pluggable SFX provider architecture designed for **zero OAuth friction in v1**:
    1. **Zero-key Open CC0 Catalogs** (e.g., EditAtlas public 2,278-sound GitHub catalog with SHA-256 verification).
    2. **User Local SFX Folders** (indexed local drive libraries).
    3. **Freesound API v2 (API-Token mode)** for searching and downloading HQ MP3/OGG previews _(full Freesound OAuth2 uncompressed WAV download deferred as an optional v2 enhancement so v1 avoids running a local OAuth2 browser redirect server)_.
  - **License-aware:** Every candidate returns title, duration, preview URL, author, and license (`CC0`, `CC-BY`, etc.). Attribution metadata is logged alongside downloaded files in a project-local `sfx-cache/` folder before importing into the PR/AE project bin and placing on the timeline/comp.
  - Optional API tokens (e.g., Freesound token) are stored via `@pulse/security` or `.env` (never hardcoded or committed).

### 6.5 Modern In-App Panel UI & Live Action Log (`@pulse/panel-ui`)

Shared React 19 + Tailwind CSS component library embedded identically in both `pulse-premiere` and `pulse-ae` CEP panels (matching Adobe's dark spectrum aesthetic while feeling modern and crisp):

- **Header Bar:** App identity (`Pulse · Premiere` / `Pulse · After Effects`), live encrypted connection pill (`Connected · Encrypted`, `Waiting for Agent`, `Pairing Required`), active MCP client name, and quick **Lock / Disconnect** button.
- **Live Action Log (Primary View):**
  - Real-time chronological stream of every AI action: timestamp, tool badge (e.g., `ae.apply_effect`, `pr.ripple_cut`, `media.sfx_import`, `vision.capture`), human-readable summary, execution latency (`ms`), status (`Running`, `Success`, `Blocked`, `Error`), expandable JSON payload diff, and one-click **Undo Group** trigger where supported.
  - Filter by status/category + Export Session Log button for bug reports.
- **Plugins & Capabilities Tab:** Searchable list of discovered effects/plugins on the machine, rescan trigger, and live HostAdapter capability diagnostics.
- **Security & Settings Tab:** Pairing key wizard, permission tier toggles (`Auto-Edit` vs. `Ask Before Mutate`, `Allow Raw Script` default OFF), preview capture quality/scale, SFX provider keys status, and port/diagnostics check.

### 6.6 Skill Ecosystem & Optional Learning Modes (`@pulse/skill-manager`)

- **Clean Skill Separation (Decided — Option 2A):**
  - `.agents/skills/` holds **only** tool-agnostic editing/motion/color/sound/video-analysis craft skills (MIT / Apache-2.0) plus freshly authored **Pulse-native** Premiere & After Effects skills.
  - Third-party Adobe-bridge reference skills (13 skills targeting external MCPs/CLIs, including `CC-BY-SA-4.0` Premiere scripts) are isolated in `docs/reference-skills/` strictly for internal engineering study and excluded from distribution.
- **One-Command Local/Targeted Install:** `pulse skills install --target claude|antigravity|codex --scope project|user` (defaults strictly to **project scope**; never touches global directories unless `--scope user` is explicitly passed by the user).
- **Optional Learning Modes — Deterministic Extraction + Host AI Synthesis _(Architecture Call)_:**
  - Pulse requires **zero external LLM/VLM API keys or MCP Sampling dependencies**. Its MCP tools perform deterministic local extraction, while dedicated Pulse `SKILL.md` playbooks guide the connected AI agent (Claude Code / Antigravity / Codex) to inspect the extracted telemetry/contact sheets and author the reusable skill files:
  - **Mode 1 — Learn from Project (`extract_project_style`):** Extracts structured JSON telemetry from a selected PR sequence or AE composition (cut rhythm, effect stacks & `matchName`s, keyframe easing curves, expression patterns, audio ducking levels) so the AI agent compiles it into a clean `SKILL.md` + recipe JSON in the project's local skills directory.
  - **Mode 2 — Learn from Reference Video (`extract_reference_breakdown`):** Uses `@pulse/media-engine` (scene-cut detection, beat/audio analysis, keyframe contact sheets) + `rea-video` methodology to hand structured shot telemetry & visual grids to the AI agent, which writes an editable `VIDEO.md` + Pulse recipe ready to adapt onto the user's real footage in PR/AE.

---

## 7. Dev-Team Standards & Master Roadmap (Scratch to Master)

### Engineering Standards

- **Package Manager & Orchestration:** `pnpm` workspaces + `Turborepo` (fast cached builds & tests across all packages/apps).
- **Code Quality:** TypeScript `strict: true`, ESLint flat config, Prettier, Zod runtime validation on every RPC/MCP boundary.
- **Testing Pyramid:**
  - _Unit tests (Vitest):_ Protocol schemas, HMAC/pairing cryptography, silence/beat math, SFX provider parsing, skill installer path safety.
  - _Contract / Mock-Host tests:_ Full MCP Server ↔ WebSocket Security Gateway ↔ Mock `HostAdapter` integration suite running in CI without needing Adobe installed.
  - _Adobe Smoke Test Checklist:_ Documented manual/semi-automated verification harness against real PR 2025 & AE 2025 on Windows 11 before every milestone tag.
- **Git & Release Discipline:**
  - Protected `main` branch, feature branches (`feat/*`, `fix/*`, `docs/*`), Conventional Commits, GitHub Actions CI on every push/PR, Changesets for versioning & changelogs.

### Master Delivery Roadmap (Recommended Sequence)

> **Builder's Sequence Call:** Build the shared foundation first, then complete **After Effects (`pulse-ae`)** as the first full vertical slice (because AE's DOM is deepest and cleanest for proving pairing, effect discovery, mutations, undo groups, visual capture, and the Action Log end-to-end), immediately followed by **Premiere Pro (`pulse-premiere`)** + **Media/SFX Engine** (where silence cutting, transcription, and SFX placement shine brightest), then unify both with the one-click installer and optional learning modes. _(This order can be swapped to Premiere-first if preferred.)_

| Milestone                                                      | Scope                                                                                                                                                                                                                                                                                                                     | Exit Criteria ("Done" Looks Like)                                                                                                                                                                                                               |
| :------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M0 · Team Foundation & Core Protocol**                       | Monorepo scaffold (`pnpm` + Turbo), CI pipeline, `@pulse/protocol`, `@pulse/security` (encrypted pairing, HMAC, Win11 DPAPI keystore, replay guard).                                                                                                                                                                      | CI green; full unit + integration tests proving pairing, rejection of unsigned/replayed/bad-origin requests, and encrypted secret persistence.                                                                                                  |
| **M1 · Shared Panel UI & `pulse-ae` End-to-End**               | `@pulse/panel-ui` (dark studio UI + Live Action Log + Pairing Wizard + Plugin Browser) + `apps/pulse-ae` (CEP 12 plugin, TS→ES3 host adapter, `@pulse/ae-mcp` with project/comp/layer/effect/keyframe/expression/vision tools).                                                                                           | Open AE 2025 on Win11 → panel auto-connects securely → AI lists all installed AE effects/plugins, builds an animated comp, captures a frame to verify visually, and every step streams cleanly in the Action Log with atomic Undo.              |
| **M2 · Media Intelligence, SFX & `pulse-premiere` End-to-End** | `@pulse/media-engine` (FFmpeg probe, local Whisper/VAD silence detection, beat detection, license-aware SFX search/download) + `apps/pulse-premiere` (CEP 12 plugin, TS→ES3 host adapter, `@pulse/premiere-mcp` with timeline/cut/effect/audio/color/vision tools).                                                       | Open PR 2025 on Win11 → AI reads raw footage, auto-cuts silences cleanly on the timeline, searches & imports a matching SFX onto the beat, applies color/effects, captures playhead frame to verify, and logs every action in the PR panel.     |
| **M3 · CLI Installer, Skill Manager & Optional Learning**      | `tools/installer` (`pulse setup`, `pulse doctor`, PowerShell/winget bootstrap, Win11 CEP deployment + CSXS debug flags + MCP auto-registration for Claude Code/Antigravity/Codex), `@pulse/skill-manager` + Pulse-native PR/AE skills, plus optional `extract_project_style` and `extract_reference_breakdown` workflows. | Fresh Win 11 machine with Node 20+ (or via bootstrap script) installs Pulse in one CLI command, pairs per-agent keys, installs local skills cleanly, and passes `pulse doctor` (Node, CEP, FFmpeg, Whisper check) for both PR 2025 and AE 2025. |
| **M4 · Community Hardening & Master Release**                  | Cross-platform macOS verification, security audit, comprehensive docs/contributing/issue templates, demo workflows, v1.0 release prep (ready to flip public when desired).                                                                                                                                                | Zero critical/high security findings; external contributor can clone, build, test, and install cleanly from README alone.                                                                                                                       |
| **M5 · Future Expansion (Post-v1)**                            | Premiere Pro **UXP HostAdapter** (for PR 2026+ CEP deprecation resilience) and optional **Native C++ Companion** module (for locked PR third-party effect params & ultra-fast GPU frame streaming).                                                                                                                       | Plugs into existing `HostAdapter` contract with zero breaking changes to MCP tools, Security, UI, or Skills.                                                                                                                                    |

---

## 8. Explicitly Left to the Builder / Planning Phase

The following implementation details are intentionally left to the implementation plan (`writing-plans`) within the constraints above:

- Exact port persistence file format and IPC discovery lock file structure under `%LOCALAPPDATA%\Pulse` / `~/Library/Application Support/Pulse`.
- Choice of Node.js WebSocket library (`ws`) and Vite/esbuild bundler configuration for TS→ES3 ExtendScript compilation.
- Exact visual styling tokens (spacing, typography scale, dark surface palette) inside `@pulse/panel-ui`, provided it harmonizes cleanly with Adobe Spectrum dark mode.
- Exact granularity and naming of individual MCP tool schemas within the defined domain groups (`project`, `timeline`/`comp`, `effects`, `vision`, `media`, `sfx`, `skills`).
- Specific local Whisper runner invocation details (detecting user-installed `faster-whisper` / `whisper.cpp` / Python runtime via `pulse doctor`).
