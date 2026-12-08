# Releasing `@zacharytamas/splint`

Releases, semantic versioning, changelog generation, git tags, and GitHub Releases run through [Changesets](https://changesets.dev) (`@changesets/cli` v3 and `changesets/action@v2`). The Release workflow publishes to npm through npm Trusted Publishing (OIDC) with Sigstore provenance attestations.

## Day-to-day release workflow

### 1. Add a changeset with your PR

Before you open or merge a PR with a user-facing fix, feature, or breaking change, run:

```bash
pnpm changeset
```

To create a changeset without interactive prompts, run:

```bash
pnpm changeset --patch @zacharytamas/splint -m "Fix hoisted Biome binary resolution"
pnpm changeset --minor @zacharytamas/splint -m "Add Oxlint type-aware preset"
```

Commit the generated `.changeset/<random-name>.md` file with your PR. Internal refactors, CI tweaks, tests, and docs-only PRs do not need a changeset.

### 2. Review and merge the automated release PR

When PRs containing `.changeset/*.md` files merge into `main`, `.github/workflows/release.yml` opens or updates a pull request titled:

```text
chore(release): version packages
```

That PR performs three updates:

- Bumps `version` in `package.json` to match the highest semver bump across pending changesets.
- Prepends GitHub-linked PR and commit entries to `CHANGELOG.md` and formats the file with Biome.
- Removes the consumed `.changeset/*.md` files.

### 3. Publish by merging the release PR

When you merge `chore(release): version packages` into `main`, `.github/workflows/release.yml` runs `pnpm release:publish` (`changeset publish`), which performs three steps:

1. Runs `prepublishOnly` (`pnpm typecheck && pnpm lint && pnpm build && pnpm test && pnpm verify:pack`).
2. Publishes `@zacharytamas/splint` to npm through OIDC Trusted Publishing with cryptographic provenance.
3. Creates and pushes the git tag and publishes the matching GitHub Release with changelog notes.

### 4. Retry a failed publish

If publishing fails after the release PR merges, for example during an npm outage or after updating package settings on npm, you do not need to push another commit. Open the **Actions** tab in GitHub, select the **Release** workflow, and click **Run workflow** on `main`, or run:

```bash
gh workflow run release.yml --ref main
```

## Prereleases and snapshot releases

### Prerelease channels

To publish on a prerelease dist-tag such as `next`, `beta`, or `rc`, run:

```bash
# Enter prerelease mode (creates .changeset/pre.json)
pnpm changeset pre enter next

# Add changesets as usual, merge PRs, and merge the release PR.
# Versions publish under the `next` npm dist-tag, for example 0.3.0-next.0.

# Graduate back to stable releases:
pnpm changeset pre exit
```

### Local snapshot versions

To preview a calculated snapshot version without changing normal release history, run:

```bash
pnpm changeset version --snapshot canary
```

## Local preflight and verification scripts

| Command                 | What it does                                                                                                                                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm release:check`    | Runs `typecheck`, `lint`, `build`, `test`, and `verify:pack`.                                                                                                                                       |
| `pnpm verify:pack`      | Runs `publint --strict`, packs the `.tgz`, runs `attw --profile esm-only`, audits tarball contents, exports, presets, and leaked files, and runs an offline consumer CLI and ESM import smoke test. |
| `pnpm changeset:status` | Lists pending changesets and the planned semver bump.                                                                                                                                               |
| `pnpm release:plan`     | Shows what `changeset publish` would publish or tag right now.                                                                                                                                      |
| `pnpm version-packages` | Applies pending changesets to `package.json` and `CHANGELOG.md`, then formats `CHANGELOG.md` with Biome.                                                                                            |
