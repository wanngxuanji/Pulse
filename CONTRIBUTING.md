# Contributing to Pulse

Thank you for contributing to **Pulse**. Every change in this repository follows strict engineering, security, and skill-hygiene standards.

---

## Branching & Commits

- **`main` stays green:** Never commit broken builds, failing tests, or lint errors to `main`.
- **Feature / Milestone Branches:** Create focused branches such as `feat/m0-foundation-security`, `fix/...`, or `docs/...`.
- **Conventional Commits:** Use standard prefixes (`feat:`, `fix:`, `chore:`, `test:`, `docs:`, `refactor:`) with optional scopes (e.g., `feat(protocol): ...`, `chore: ...`).

---

## Development & TDD Workflow

1. **Test-Driven Development:** Write failing unit/contract tests in Vitest before implementing new behavior, then verify the minimal implementation turns the suite green.
2. **Quality Gates:** Before opening a PR or committing milestone work, verify all workspace checks pass cleanly:
   ```bash
   pnpm install
   pnpm lint
   pnpm typecheck
   pnpm build
   pnpm test
   pnpm format:check
   ```
3. **Cross-Platform & Toolchain Discipline:**
   - Target Windows 11 first while keeping OS paths, process spawning, and credential storage behind clean abstractions for macOS.
   - Avoid native C++ (`node-gyp`) dependencies in core packages so installs succeed cleanly on Node.js 20–24 without Visual Studio Build Tools.
4. **Security & Host Safety:**
   - Never bind local bridges to `0.0.0.0` or omit `Origin` header checks.
   - Never log or commit pairing keys, session secrets, or `.env` files.

---

## Global-Skill & Reference Hygiene Rules

- **No global config pollution:** Tests, scripts, and CLI tooling must **never** modify global agent directories (`~/.claude`, `~/.gemini`, `~/.codex`, `~/.agents`) unless the user explicitly opts in via CLI flags.
- **Preserve `.agents/skills/`:** The 65 curated MIT/Apache-2.0 video/motion craft skills in `.agents/skills/` are project-local and must remain untouched by tooling refactors.
- **Keep `docs/reference-skills/` isolated:** The 13 third-party Adobe-bridge reference skills in `docs/reference-skills/` are reference-only and must never be bundled, installed, or mixed into active skill manifests.
