# Changesets

This repository uses [Changesets](https://github.com/changesets/changesets) to manage versioning, changelog generation, and npm releases for `@zacharytamas/splint`.

## Adding a Changeset

When making a user-facing change (bug fix, feature, or breaking change), run:

```bash
pnpm changeset
```

Or non-interactively:

```bash
pnpm changeset --patch @zacharytamas/splint -m "Short summary of the change"
pnpm changeset --minor @zacharytamas/splint -m "Short summary of the feature"
```

Commit the generated `.changeset/*.md` file with your PR. When merged to `main`, GitHub Actions opens or updates a `chore(release): version packages` PR that bumps `package.json`, updates `CHANGELOG.md`, and publishes to npm with provenance once merged.

See [RELEASING.md](../RELEASING.md) for the full release and one-time setup guide.
