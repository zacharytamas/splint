# Releasing `@zacharytamas/splint`

Releases, semantic versioning, changelog generation, git tags, and GitHub Releases are automated with [Changesets](https://changesets.dev) (`@changesets/cli` v3 + `changesets/action@v2`) and published to npm via **npm Trusted Publishing (OIDC)** with automatic Sigstore provenance attestations.

---

## One-Time Setup (Before the First Automated Release)

### 1. Bootstrap the package on npm (initial publish only)

npm only lets you configure a **Trusted Publisher** on a package's settings page after the package exists on npmjs.com. For the very first publish (`0.2.0`):

```bash
pnpm release:check
pnpm login
pnpm publish --access public
```

Once `@zacharytamas/splint@0.2.0` is live on npm, revoke/do not store any long-lived `NPM_TOKEN` in GitHub secrets — all subsequent releases authenticate through GitHub Actions OIDC.

### 2. Configure npm Trusted Publishing (OIDC)

1. Open `@zacharytamas/splint` on [npmjs.com](https://www.npmjs.com/) → **Settings** → **Trusted Publisher**.
2. Select **GitHub Actions** and fill in:
   - **Organization / User:** `zacharytamas`
   - **Repository:** `splint`
   - **Workflow filename:** `release.yml`
   - **Environment name:** _(leave blank unless you add an `environment:` block to `.github/workflows/release.yml`)_
3. Save. Under **Publishing access**, you can optionally require 2FA or restrict token publishing so only the Trusted Publisher workflow can publish.

### 3. Enable Release PR creation in GitHub Actions

1. Open the GitHub repository → **Settings** → **Actions** → **General**.
2. Under **Workflow permissions**, ensure **Allow GitHub Actions to create and approve pull requests** is enabled.
3. Make sure **no** `NPM_TOKEN` secret or env var is wired into `.github/workflows/release.yml` (passing `NPM_TOKEN` overrides OIDC Trusted Publishing).

_(Optional)_ If you want a manual approval click before npm publish, create a GitHub Environment (e.g., `npm`) with required reviewers, add `environment: npm` to `.github/workflows/release.yml`, and enter `npm` as the Environment name in npmjs.com Trusted Publisher settings.

---

## Day-to-Day Release Workflow

### 1. Add a changeset with your PR

For any user-facing fix, feature, or breaking change, add a changeset before opening/merging your PR:

```bash
pnpm changeset
```

Or non-interactively (great for scripts and coding agents):

```bash
pnpm changeset --patch @zacharytamas/splint -m "Fix hoisted Biome binary resolution"
pnpm changeset --minor @zacharytamas/splint -m "Add Oxlint type-aware preset"
```

Commit the generated `.changeset/<random-name>.md` file with your PR. Internal refactors, CI tweaks, tests, and docs-only PRs do not need a changeset.

### 2. Review and merge the automated Release PR

When PRs containing `.changeset/*.md` files merge into `main`, `.github/workflows/release.yml` automatically opens (or updates) a pull request titled:

```text
chore(release): version packages
```

That PR:

- Bumps `"version"` in `package.json` according to the highest semver bump across pending changesets.
- Prepends GitHub-linked PR/commit/author entries into `CHANGELOG.md` (formatted with Biome).
- Removes the consumed `.changeset/*.md` files.

### 3. Automatic publish on Release PR merge

When you merge `chore(release): version packages` into `main`, `.github/workflows/release.yml` runs `pnpm release:publish` (`changeset publish`), which:

1. Runs `prepublishOnly` (`pnpm typecheck && pnpm lint && pnpm build && pnpm test && pnpm verify:pack`).
2. Publishes `@zacharytamas/splint` to npm using OIDC Trusted Publishing with cryptographic provenance.
3. Creates and pushes the git tag and publishes the corresponding GitHub Release with changelog notes.

---

## Prereleases & Snapshot Releases

### Prerelease channels (`next`, `beta`, `rc`)

```bash
# Enter prerelease mode (creates .changeset/pre.json)
pnpm changeset pre enter next

# Add changesets as usual, merge PRs, and merge the Release PR.
# Versions publish as e.g. 0.3.0-next.0 under the `next` npm dist-tag.

# Graduate back to stable releases:
pnpm changeset pre exit
```

### Local snapshot / canary test versions

To preview a calculated snapshot version without affecting normal release history:

```bash
pnpm changeset version --snapshot canary
```

---

## Local Preflight & Verification Scripts

| Command                 | What it does                                                                                                                                                                                                                  |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm release:check`    | Runs full `typecheck`, `lint`, `build`, `test`, and `verify:pack`.                                                                                                                                                            |
| `pnpm verify:pack`      | Runs `publint --strict`, packs the real `.tgz`, runs `attw --profile esm-only`, audits tarball contents / exports / Biome & Oxlint presets / leaked files, and runs an isolated offline consumer CLI + ESM import smoke test. |
| `pnpm changeset:status` | Lists pending changesets and the planned semver bump.                                                                                                                                                                         |
| `pnpm release:plan`     | Shows what `changeset publish` would publish or tag right now.                                                                                                                                                                |
| `pnpm version-packages` | Locally applies pending changesets to `package.json` and `CHANGELOG.md`.                                                                                                                                                      |
