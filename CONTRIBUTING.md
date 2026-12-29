# Contributing to Spindle

Run `pnpm install --frozen-lockfile` and `pnpm check` from the repository root. For runtime changes, also run `bun --bun run check`.

For site builds, Cloudflare setup and rollback, see [Deploy the Spindle docs](packages/web/README.md).

## Describe a release

Run `pnpm changeset` when a change affects users of a published package. Select `spindle-runtime` for the CLI or library and `standardagent-code-reviewer` for the reviewer, choose a version bump, and describe what users can do after the change. Include migration steps for breaking changes. Commit the generated Markdown file with the change.

Skip the changeset for internal refactors, tests, and documentation that leave runtime behavior unchanged. The workspace root and conformance package stay private.

The reviewer lists `spindle-runtime` as a peer dependency with `workspace:^`. Changesets bumps the reviewer whenever a `spindle-runtime` release leaves that range, so check the reviewer's changelog in the Version Packages PR.

## Test the npm package

From the repository root, build a tarball and test it outside the workspace.

```sh
out=$(mktemp -d)
archive=$(cd packages/runtime && npm pack --silent --pack-destination "$out")
bash scripts/check-package.sh "$out/$archive"
```

The check installs the tarball, imports the library, checks both CLI platforms, and runs a generated project without a model key.

`packages/code-reviewer/test/package.test.ts` packs the reviewer with `pnpm pack`, as the release workflow does, installs it beside its peers, and runs a scripted review through the installed agent. It runs with the rest of the suite.

Publish the reviewer only from a tarball that pnpm packed, such as the Release workflow's `changeset-pack-*` artifact. Its `spindle-runtime` peer is `workspace:^`. `pnpm pack` replaces that with a version range, but `npm pack` and `npm publish` copy it unchanged, and npm cannot install the result.

## Publish the first release

1. In GitHub Actions settings, allow GitHub Actions to create pull requests. Leave the repository variable `NPM_PUBLISH_ENABLED` unset.
2. Merge the release setup and wait for the Release workflow on `main`. Check the commit and download its `changeset-pack-*` artifact. Extract it and open the directory containing `publish-plan.json`.
3. Check that the plan lists only `spindle-runtime@0.1.0` with public access and the `latest` tag. Run `npm publish --dry-run --json ./packages/spindle-runtime-0.1.0.tgz` and review the files.
4. Sign in with `npm login`. Run `npm publish --access public ./packages/spindle-runtime-0.1.0.tgz` and complete the two-factor prompt.
5. Verify `npm view spindle-runtime@0.1.0 version dist.integrity` against the dry run. Create the GitHub release at the tested commit with tag `spindle-runtime@0.1.0` and the [changelog](packages/runtime/CHANGELOG.md) entry.

## Automate later releases

Changesets opens or updates the **Version Packages** PR after CI passes on `main`. If GitHub prompts you, select **Approve workflows to run** on that PR. Review the version and changelog before merging.

Configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) separately for `spindle-runtime` and `standardagent-code-reviewer`. For both packages, select GitHub Actions, owner `zacharytamas`, repository `spindle-runtime`, and workflow `release.yml`. Leave the environment blank and allow direct publishing. Set the GitHub Actions repository variable `NPM_PUBLISH_ENABLED` to `true`. Each package needs its first automated publish within two days of configuring trust. If a connection expires, delete it and create it again before the next release.

After the merge, the Release workflow runs CI, tests the packed artifact, and publishes it with npm provenance for a public repository. Changesets creates the tag and GitHub release. Clear the variable to pause future publishes. While enabled, any push to `main` can publish an unpublished version when no changesets remain.

## Ship the preview executables

Each `spindle-runtime` release also gets `spindle-preview-linux-x64.tar.gz` and `spindle-preview-linux-arm64.tar.gz`, with their checksums, on its GitHub release. `scripts/build-binary.sh` compiles the packed tarball with `bun compile`, and `scripts/check-binary.sh` runs the result without Node or Bun. `bun compile` is experimental and can't cross-compile, so `.github/workflows/binary.yml` builds each one on its own runner. If a build fails, the npm release still goes out, without either executable.

Each archive includes `THIRD-PARTY-NOTICES.txt`. `scripts/binary-notices.mjs` writes it from the packages that `bun compile` bundled and from the license files of the Bun version that compiled them. The build fails if a bundled package has no license file.

The executable replaces Node, not a project's dependencies. A project still needs `npm install`. It interprets project code that it loads from disk, so a tool that spends its time computing runs faster on `bun --bun run spindle`.
