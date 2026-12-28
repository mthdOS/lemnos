# chore/publish-parade

State: BLOCKED on the account owner, for the steps under "Remaining"
Base SHA: `73cf50f` (`main`)

## Goal

Put `@mthd/parade` on npm and the documentation on `parade.method.computer`.

## Decisions

- The npm package is `@mthd/parade`, the repository is `mthdOS/parade`, and the documentation is at `parade.method.computer`.
- The first version is 0.4.0. `release-0.4.0.md` says why, and has the release notes.
- Restrict the trusted publisher to `npm stage publish`, and the `npm-release` environment to the `main` branch.

## Remaining

These need the account owner:

1. Get a trademark check on "Parade". Parade (parade.ai) sells AI software to freight brokers under the same name.
2. Publish `@mthd/parade@0.4.0` by hand, then add a trusted publisher for `publish.yml`. "The first version" in `docs/playbooks/release.md` has the steps.
3. Add the `CLOUDFLARE_API_TOKEN` secret. The next push to `main` that touches the site then deploys it. When it is live, set `homepage` in `packages/ts/package.json` to `https://parade.method.computer`.
4. Retire the packages, the domain and the hosting project of the project's earlier names. `git show 7d00794:docs/work/handoffs/rename-to-parade.md` lists them. Redirect the domain only after step 3.
5. Decide whether `inputFingerprint` in `outcome.evidence` becomes a hash. It holds the input as plain text. `postgresStore()` saves only a hash of it.

## Next

Step 1.
