## Summary

<!-- Describe what this PR changes and why. -->

## Related Issue

<!-- Fixes #... or Relates to #... -->

## Type of Change

- [ ] Bug fix (`fix:`)
- [ ] New feature (`feat:`)
- [ ] Security hardening (`security:` / `fix(security):`)
- [ ] Documentation / templates (`docs:`)
- [ ] Chore / CI / tooling (`chore:`)

## Security & Hygiene Checklist

- [ ] No pairing keys (`pulse-pair-v1.*`), PINs, DPAPI blobs, Keychain secrets, or API keys are logged or committed.
- [ ] No global agent directories (`~/.claude`, `~/.gemini`, `~/.codex`, `~/.agents`) are mutated unless `--scope user` is explicitly opted in.
- [ ] No native C++ (`node-gyp`) addons were added to core packages.
- [ ] Any ExtendScript host changes (`host/src/`) compile cleanly to strict ES3 via `host/build-host.mjs`.
- [ ] Any new skill changes preserve MIT/Apache-2.0 hygiene in `.agents/skills/` and keep `docs/reference-skills/` isolated.

## Verification Checklist

- [ ] `pnpm build` passes across all 10 workspace packages
- [ ] `pnpm typecheck` passes with zero errors
- [ ] `pnpm lint` passes with zero errors
- [ ] `pnpm format:check` passes cleanly
- [ ] `pnpm test` passes 100%
- [ ] `node tools/installer/dist/cli.js doctor --json` emits valid secret-free JSON
- [ ] Added a `.changeset/*.md` file if this PR introduces user-facing package changes (or N/A)
- [ ] Real Adobe Premiere Pro 2025 / After Effects 2025 smoke check completed (if host behavior changed)
