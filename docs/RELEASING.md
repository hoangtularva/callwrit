# Releasing

Pushing a tag `vX.Y.Z` runs [release.yml](../.github/workflows/release.yml): all CI checks, build, publish to npm, PyPI and GHCR, install everything on a clean machine, then create the GitHub Release. Published version numbers are permanent: a mistake needs a new version.

## One-time set-up (owner)

1. **GitHub**: Settings → Environments → new environment `release`, with yourself as required reviewer. Do this first: without it GitHub creates the environment unprotected and publishing starts without asking.
2. **npm**: enable 2FA and create the organisation `callwrit`.
3. **npm, first publish**: npm only accepts a trusted publisher for a package that already exists, so publish one release candidate by hand from a clean checkout:

   ```bash
   npm login
   npm ci && npm run package
   for d in core sdk-ts mcp-gateway; do
     (cd packages/$d && npm version 0.2.0-rc.0 --no-git-tag-version && npm publish --tag rc)
   done
   git checkout packages
   ```

4. **npm, trusted publisher**: for each of the three packages, Settings → Trusted publisher → GitHub Actions: owner `hoangtularva`, repository `callwrit`, workflow `release.yml`, environment `release`.
5. **PyPI**: enable 2FA, then Account → Publishing → add a *pending* publisher: project `callwrit`, owner `hoangtularva`, repository `callwrit`, workflow `release.yml`, environment `release`. This does not reserve the name until the first release.

## Each release

1. `node scripts/version.mjs set X.Y.Z`
2. In `CHANGELOG.md`, replace `(unreleased)` with the date. The workflow refuses the tag otherwise.
3. Merge to `main` with CI green, then `git tag vX.Y.Z && git push origin vX.Y.Z`.
4. Approve the `release` environment in the workflow run.
5. First release only: on GitHub, set the `callwrit` container package to public.

If one publish job fails, re-run the failed jobs: versions that are already published are skipped.
