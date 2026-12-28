# chore/publish-parade

State: BLOCKED on the account owner, for the steps under "Remaining"
Base SHA: `73cf50f` (`main`)

## Goal

Put the documentation on `parade.method.computer`, and let CI stage new versions of `@mthd/parade`. Version 0.4.0 is on npm.

## Decisions

- The npm package is `@mthd/parade`, the repository is `mthdOS/parade`, and the documentation is at `parade.method.computer`.
- Restrict the trusted publisher to `npm stage publish`, and the `npm-release` environment to the `main` branch.

## Remaining

These need the account owner:

1. Add a trusted publisher for `publish.yml` to the package, and limit the `npm-release` environment to `main`. "Set up trusted publishing" in `docs/playbooks/release.md` has the steps.
2. Add the `CLOUDFLARE_API_TOKEN` secret. The next push to `main` that touches the site then deploys it. When it is live, set `homepage` in `packages/ts/package.json` to `https://parade.method.computer`, and link the README to the site.
3. Retire the packages, the domain and the hosting project of the project's earlier names. `git show 7d00794:docs/work/handoffs/rename-to-parade.md` lists them. Redirect the domain only after step 2.
4. Decide whether `inputFingerprint` in `outcome.evidence` becomes a hash. It holds the input as plain text. `postgresStore()` saves only a hash of it.

## Next

Step 1.
