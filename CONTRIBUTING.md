# Contributing to Pulse

Thank you for contributing to **Pulse**. Every change in this repository follows strict engineering, security, cross-platform, and skill-hygiene standards. By participating in this project, you agree to abide by the [Code of Conduct](CODE_OF_CONDUCT.md).

---

## Prerequisites

- **Node.js** `>=20.0.0` (CI runs Node 22; baseline tested on Node 24)
- **pnpm** `11.21.0` (`corepack enable` or standalone pnpm)
- **Zero native C++ (`node-gyp`) addons:** Core packages must install, build, and test cleanly across `windows-latest`, `ubuntu-latest`, and `macos-latest` without Visual Studio Build Tools or Xcode native compilation.

---

## Development Setup & Quality Gates

```bash
# Install all workspace dependencies
pnpm install

# Build all 10 workspace packages (including TS -> ES3 ExtendScript & Vite CEP bundles)
pnpm build

# Run strict TypeScript typechecking across all workspaces
pnpm typecheck

# Run ESLint flat config (zero warnings/errors policy)
pnpm lint

# Check Prettier formatting
pnpm format:check

# Run full Vitest unit, contract, and threat-model audit test suites
pnpm test
```

You can also inspect your local environment without modifying files:

```bash
node tools/installer/dist/cli.js doctor --json
```

---

## Branching, Commits & Changesets

- **`main` stays green:** Never commit broken builds, failing tests, lint errors, or formatting diffs to `main`.
- **Feature / Fix Branches:** Use focused branches such as `feat/short-topic`, `fix/short-topic`, or `docs/short-topic`.
- **Conventional Commits:** Use standard prefixes (`feat:`, `fix:`, `chore:`, `test:`, `docs:`, `refactor:`) with optional package scopes (e.g., `feat(security): ...`, `fix(premiere): ...`).
- **Changesets:** User-facing changes across the 10 lockstepped `@pulse/*` packages should include a changeset file under `.changeset/` (see [`.changeset/README.md`](.changeset/README.md)).

---

## Engineering & Host Guidelines

### 1. Test-Driven Development

Write failing unit or contract tests in Vitest before implementing new behavior, then verify the minimal implementation turns the suite green across all affected packages.

### 2. Strict ES3 ExtendScript Host Discipline

Adobe Premiere Pro and After Effects CEP hosts execute an ES3 ExtendScript engine:

- Host sources under `apps/pulse-premiere/cep-plugin/host/` and `apps/pulse-ae/cep-plugin/host/` are compiled by esbuild to ES3 and validated by each app's `host/build-host.mjs` ES3/ES5-method guard.
- Avoid ES5+ runtime helpers (`.map`, `.filter`, `.forEach`, `Object.keys`, `Array.isArray`, etc.) in ExtendScript host code; use explicit `for` loops and ES3-safe helpers instead.
- Never rely on Node-only APIs inside host `.jsx` code; keep Node logic (ZIP parsing, PNG stitching, FFmpeg, Keychain/DPAPI) in the CEP Node/browser runtime or MCP server.

### 3. Zero-Native-Addon Policy

- Do not add `node-gyp` / N-API native C++ dependencies to any core package.
- Prefer Node.js built-ins (`node:crypto`, `node:zlib`, `node:fs/promises`, `node:child_process`) and pure TypeScript/JavaScript implementations so Windows 11, macOS, and Linux installs remain portable and deterministic.

### 4. Security & Host Safety

See [`SECURITY.md`](SECURITY.md) for the full threat model. At minimum:

- Never bind local servers to `0.0.0.0` or relax `Origin` header CSWSH checks.
- Always spawn subprocesses (`ffmpeg`, `ffprobe`, `aerender`, `/usr/bin/security`, `powershell.exe`, `reg.exe`, `defaults`) with `shell: false` and explicit argument arrays.
- Never print, log, or commit raw pairing keys (`pulse-pair-v1.*`), 6-digit PINs, DPAPI `.dpapi` blobs, macOS Keychain secrets, or API keys.
- In Premiere Pro co-editing workflows, edit the user's active sequence in place using silent `_Pulse_Backups` checkpoints rather than auto-switching away from the active sequence.

---

## Global-Skill & License Hygiene Rules

- **No global config pollution by default:** Tests, scripts, and CLI commands (`pulse setup`, `pulse skills install`) must default strictly to `--scope project` and **never** modify global agent directories (`~/.claude`, `~/.gemini`, `~/.codex`, `~/.agents`) unless the user explicitly passes `--scope user`.
- **MIT / Apache-2.0 skills only in `.agents/skills/`:** The project-local `.agents/skills/` directory contains **69** MIT/Apache-2.0 skills (**65** curated video/motion craft skills + **4** MIT-licensed Pulse-native skills: `pulse-premiere-coeditor`, `pulse-ae-motion-craft`, `pulse-learn-from-project`, `pulse-learn-from-video`). Never vendor CC-BY-SA, GPL, or unlicensed third-party skills into `.agents/skills/`.
- **Keep `docs/reference-skills/` isolated:** The **13** third-party Adobe-bridge reference skills in `docs/reference-skills/` are read-only architecture references and must never be bundled, installed, or mixed into active skill manifests (`@pulse/skill-manager` enforces this programmatically).
