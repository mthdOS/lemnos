# chore/publish-parade

State: BLOCKED on the account owner, for the steps under "Remaining"
Base SHA: `73cf50f` (`main`)

## Goal

Let CI stage new versions of `@mthd/parade`, and retire the project's earlier names. The package is on npm, and the documentation is on `parade.method.computer`.

## Decisions

- The npm package is `@mthd/parade`, the repository is `mthdOS/parade`, and the documentation is at `parade.method.computer`.
- Restrict the trusted publisher to `npm stage publish`, and the `npm-release` environment to the `main` branch.

## Remaining

These need the account owner:

1. Add a trusted publisher for `publish.yml` to the package, and limit the `npm-release` environment to `main`. "Set up trusted publishing" in `docs/playbooks/release.md` has the steps.
2. Retire the packages, the domain and the hosting project of the project's earlier names. `git show 7d00794:docs/work/handoffs/rename-to-parade.md` lists them.
3. Decide whether `inputFingerprint` in `outcome.evidence` becomes a hash. It holds the input as plain text. `postgresStore()` saves only a hash of it.

## Next

Step 1.
