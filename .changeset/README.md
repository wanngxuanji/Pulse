# Changesets

This repository uses [Changesets](https://github.com/changesets/changesets) to manage lockstepped semantic versioning and release notes across all 10 `@pulse/*` workspace packages (`fixed` group in `.changeset/config.json`).

## Adding a Changeset

When a pull request introduces a user-facing change, add a markdown file under `.changeset/` (either via `pnpm dlx @changesets/cli` or manually):

```markdown
---
"@pulse/cli": minor
---

Short, user-facing description of the change.
```

Because all 10 `@pulse/*` packages are configured in a single `fixed` group, bumping any package keeps the entire Pulse suite aligned on the same version number.

## Releasing

1. Ensure `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, and `pnpm test` pass cleanly across `windows-latest`, `ubuntu-latest`, and `macos-latest`.
2. Run `pnpm dlx @changesets/cli version` to apply pending changesets and update `CHANGELOG.md` files.
3. Verify the resulting diff, commit the version bump, and tag the release (e.g., `v1.0.0`).
