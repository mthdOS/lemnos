# chore/publish-parade

State: BLOCKED on the account owner, for the steps under "Remaining"
Base SHA: `41f51cf` (`main`)

## Goal

Put `@mthd/parade` on npm and the documentation on `parade.method.computer`.

## Decisions

- The npm package is `@mthd/parade`, the repository is `mthdOS/parade`, and the documentation is at `parade.method.computer`.
- Any version number is free, because the package is unpublished and this repository has no tags. Choose one above 0.3.2, because older clones can hold tags up to `v0.3.2`.
- Restrict the trusted publisher to `npm stage publish`, and the `npm-release` environment to the `main` branch.

## Remaining

These need the account owner:

1. Get a trademark check on "Parade". Parade (parade.ai) sells AI software to freight brokers under the same name.
2. Publish the first version by hand, then add a trusted publisher for `publish.yml`. `docs/playbooks/release.md` has the steps.
3. Add the `CLOUDFLARE_API_TOKEN` secret. The next push to `main` that touches the site then deploys it.
4. Retire the packages, the domain and the hosting project of the project's earlier names. `git show 7d00794:docs/work/handoffs/rename-to-parade.md` lists them. Redirect the domain only after step 3.
5. Decide whether `inputFingerprint` in `outcome.evidence` becomes a hash. It holds the input as plain text. `postgresStore()` saves only a hash of it.

## Next

Step 1.
