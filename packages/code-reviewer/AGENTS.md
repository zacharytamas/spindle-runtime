# Code reviewer instructions

These rules apply to `packages/code-reviewer/`. Most come from mistakes that code review caught here more than once, chiefly in `src/git.ts`.

The reviewer reads repositories it does not control. It must never change one, run a program one configures, or show the contents of a file whose name suggests credentials.

## Run Git through the wrappers

- Start Git with `runGit` in `src/subprocess.ts`, or with `exec` or `git` in `src/git.ts`. `runGit` applies the deadline, cancellation and output limit.
- Pass `cleanEnv`, which hides the user's configuration. `snapshotSettings` is the one exception: it reads the settings that change what `git add` stores.
- Once the target is resolved, read through the private Git directory with `git(repo, …)`. A snapshot also reads the work tree, but writes only to its own store.
- Support Git 2.31 and Windows. Check when Git added a flag before you use it.

## Parse paths as data

- Ask Git for `-z` output and split on NUL. A path can contain a tab, a newline, a colon or a quote.
- Split `<metadata>\t<path>` at the first tab only.
- Pass paths as literal pathspecs, because `*.ts` and `:(top)x` are also valid file names.
- Read both names of a rename or copy.
- Refuse a changed path that is not valid UTF-8. Decoding would turn two different names into the same one.
- Key records by path with a `Map`, a null-prototype object or `Object.hasOwn`. Files can be named `__proto__` or `constructor`.

## Withhold credentials on every route

`src/withheld.ts` decides which names look like credentials. When you change what the reviewer reads, check each of these:

- The diff, file and search tools all apply `withheldFor`. A new tool that shows file contents must too.
- Either name of a rename or copy withholds both.
- A credential file can be staged, untracked, or marked skip-worktree or assume-unchanged.
- A file can replace a directory, and a directory can replace a file. Withhold the credential files and keep their readable neighbors.
- The snapshot store must not receive the blob, even if no tool would show it.

## Match `git add -A` in snapshots

An uncommitted snapshot records what `git add -A` would, apart from withheld files and files a filter driver rewrites. Compare against real Git when you change it, including line endings, file modes, symlinks, submodules and ignored files.

## Report a failure as a failure

- Never turn a failed Git call into an empty result. "No changes" and "could not compare" need different answers.
- Keep `GitExitError`, `GitCancelledError` and a timeout distinct. Accept a non-zero status only by listing it in `allowed`.
- A shallow clone can name a parent it does not hold. Refuse the review instead of comparing against nothing.
- A later turn can run after the work tree is gone, so reopen from the stored Git directory and object IDs.
- Wrap each new tool in `guarded` or `investigating` from `src/steps.ts`. They set the deadline and remove private directories, even when the tool throws.

## Test against a real repository

Run `pnpm exec vitest run packages/code-reviewer` from the repository root. Reproduce a Git bug in a temporary repository instead of mocking Git's output.

| Change | Tests |
| --- | --- |
| Credential handling | `test/withheld-policy.test.ts`, `test/withheld-git.test.ts`, `test/withheld.test.ts` |
| Branch reviews, or leaving the repository untouched | `test/branch.test.ts` |
| Deadlines, cancellation and Git errors | `test/git-deadline.test.ts` |
