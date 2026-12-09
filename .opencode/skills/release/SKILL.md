---
name: release

description: Release public npm packages from this repository. Use ONLY when the user explicitly asks to release and supplies patch, minor, major, or an explicit version number.
---

# Release

Perform a release only when the user has explicitly provided one of: `patch`, `minor`, `major`, or an explicit version number. If missing, ask for it and stop.

## Versioning

This project uses standard semver semantics:

- `patch`: backward-compatible bug fixes. Increment `x.y.z` to `x.y.(z+1)`.
- `minor`: backward-compatible features. Increment `x.y.z` to `x.(y+1).0`.
- `major`: breaking changes. Increment `x.y.z` to `(x+1).0.0`.
- Explicit version: use exactly the provided version after confirming it is a valid semver version.
- Prerelease: a version with a prerelease suffix (for example `3.0.0-beta.1`) publishes to the `next` dist-tag, so `latest` stays on the last stable release.

Before editing, inspect all workspace `package.json` files. Change versions only for public packages (`private` is not `true`). Keep public Flue package versions aligned to the selected release version unless the user explicitly directs otherwise. Do not version or publish private packages.

## Workflow

1. Before any release work, run `git status --short --branch` and confirm the working directory is clean. If it is not clean, stop and ask before proceeding.
2. Read `CHANGELOG.md` and review the unreleased changes against the commits since the prior release (`git log v<PRIOR>..HEAD`). Completing the section is part of the release: write an entry for every user-facing change that is missing — the section is routinely incomplete or absent entirely, since not every commit updates it — matching the existing entry style, and leave internal-only changes (CI, repo tooling) out. Retitle `## Unreleased` to `## <VERSION> - <YYYY-MM-DD>` as part of the release changes, and confirm the section carries the customary `Updated Pi to <version>.` line when Pi moved during the cycle.
3. Check the installed versions of the Pi packages (`@earendil-works/pi-ai`, `pi-durable`, `pi-mcp`, `pi-schema`, and `chord`) against their latest npm versions. If any is outdated, warn the user and ask whether to update before continuing the release. If the user declines, continue without updating. If the user approves, review the upstream changelog for every intervening version (each package's `CHANGELOG.md` in the [Pi repository](https://github.com/earendil-works/pi)) and confirm the update is safe before updating them together, keeping each manifest's pin style. `agents` in `@flue/vite` peers on a Pi minor, so it may need to move with Pi. Let the gateway catalog-drift test judge the wire-format coverage — it fails the bar if pi's `cloudflare-ai-gateway` catalog grew an `api` family the binding dispatch does not serialize. If a package's `tsc` starts failing with a missing-module bin shim after the update, its `node_modules` bin links are stale — remove that package's `node_modules` and re-run `pnpm install`.
4. Confirm the repository is on the intended current branch and determine the selected release version.
5. Inspect all workspace package manifests and update the `version` field in each public package `package.json` to the selected release version.
6. Run `pnpm install --lockfile-only` if necessary to update version-related lockfile metadata.
7. Rebuild from scratch: remove generated build outputs for public packages, then run the repository build command (`pnpm run build` from the repository root).
8. Run repository validation before publishing: `pnpm run check` from the repository root.
9. Prepare publish artifacts: run `node scripts/prepare-publish.mjs` from the repository root. This copies the docs content into each public package's `docs/` folder (gitignored) and syncs the root `README.md` into the core packages (`@flue/cli`, `@flue/runtime`, `@flue/sdk`).
10. Publish each public package from its package directory using `pnpm publish -r --no-git-checks`, adding `--tag next` for a prerelease. Publish in dependency order when required (for this repository, publish `@flue/runtime` before packages that depend on it). The repository npm token does not cover `pi-durable-steps`; if its publish is refused (403/404), the maintainer publishes it with `npm publish --tag next` from `packages/pi-durable-steps`, and the rest publish with `pnpm -r --filter '!pi-durable-steps' publish --no-git-checks --tag next`.
11. Inspect the final diff and stage only release-generated changes, including the changelog, package versions, lockfile updates, and build or prepublish-generated tracked files.
12. Commit after publication with `git commit -m "chore: release v<VERSION>"`.
13. Tag that final commit with `git tag v<VERSION>`.
14. Push the current branch, then push the tag: `git push` followed by `git push --tags`.
15. Deploy the sites: `pnpm run deploy` in `apps/www` and in `apps/docs`, then verify the deployed site and its `/docs` respond 200. The sites deploy with `cf`; each `cloudflare.config.ts` targets `beta.flueframework.com` unless deployed with `--mode production`.
16. Post-release sweep: verify the dist-tag moved on npm (`npm info @flue/runtime dist-tags`: `latest` for a stable release; `next` for a prerelease, with `latest` unchanged) and a scratch-dir `npm install @flue/runtime@<tag>` resolves the new version; check the public tracker for `fix pending` issues the release resolves; notify version-pinned consumers where a channel exists.

## Guardrails

- Do not begin without an explicitly stated release increment or version.
- Do not alter files, build, validate, or publish until the initial clean working-directory check has succeeded and `CHANGELOG.md` has been reviewed.
- Never use a normal `pnpm publish`; always include `-r --no-git-checks` because publishing occurs from an intentionally unclean release tree before the commit.
- Never publish a prerelease without `--tag next`: it would become `latest`.
- Never commit unrelated pre-existing work.
- Never create the tag until publishing and the release commit both succeed.
- If publish fails partway through, stop and report which packages published; do not tag or push.
- If verification, commit, tag, or push fails, stop and report the failure rather than changing the requested version.
