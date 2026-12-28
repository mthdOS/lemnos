# refactor/rename-to-parade

State: BLOCKED on the account owner, for the steps under "Remaining"
Branch: `refactor/rename-to-parade`, merged into `main` in #3
Base SHA: `5d6a00411f1a80834c96a962264a8d4e729acd8d`
Head SHA: `5966124`

## Goal

Rename Lemnos to Parade.

## Decisions

- The name is a plain, short English word, like the other Method repositories (`glide`, `sweep`, `pages`). Lemnos was a Greek place name that readers had to look up.
- The name stays Parade even though Paradev (ParadevAI/Paradev), a popular open-source orchestrator for coding agents, has a similar one.
- The npm package is `@mthd/parade`, the GitHub repository is `mthdOS/parade` (renamed from `mthdOS/lemnos`, which redirects), and the docs site is `parade.method.computer`.
- `@mthd/lemnos` was never published, so it needs no deprecation notice.
- `release-0.3.2.md` keeps the name Kaji because it records what was released under it.
- `docs-site.yml` still deploys to `kaji-docs`, the name of the live Cloudflare Pages project.

## Changed

- `createLemnos` is now `createParade`, and `LemnosConfigurationError` is now `ParadeConfigurationError`. Runtime behavior is unchanged.
- `packages/ts/src/lemnos.ts` is now `parade.ts`.
- The homepage defines the word "parade" and no longer needs a font for Greek letters.

## Invariants

None changed.

## Verification

Run with Bun 1.4.4 before the commit. CI uses 1.3.11.

- `bun run readme:check`, `format:check`, `lint`, `typecheck`, `build`, `package:check`, and `package:smoke` pass.
- `bun run test`: 157 tests in 12 files pass.
- `bun install --frozen-lockfile --ignore-scripts` with Bun 1.3.11 passes.
- The built homepage shows the new name and has no sideways scroll at 320 pixels wide.

## Remaining

These need the account owner, in this order:

1. Get a trademark check on "Parade". Parade (parade.ai) sells AI software to freight brokers under the same name.
2. Choose the first `@mthd/parade` version. Any version is free: the package is unpublished and this repository has no tags. Prefer one above 0.3.2, because older clones may still hold Kaji tags up to `v0.3.2`.
3. Publish `@mthd/parade` by hand once, then add a trusted publisher for `publish.yml` in `mthdOS/parade`. The workflow cannot stage a package that does not exist yet. Allow the publisher only `npm stage publish`, and limit the `npm-release` environment to the `main` branch. Delete the "Not on npm yet" note from both READMEs before you publish, because the README is part of the package.
4. Add `parade.method.computer` to the `kaji-docs` Pages project.
5. Deploy the docs, then redirect `kaji.build`. Before steps 3 and 4 are done, the site's install command and links would fail. Merging to `main` deploys the docs automatically if the `CLOUDFLARE_API_TOKEN` secret is set.
6. Deprecate `@hiyorios/kaji` on npm, and update the notice on `@irogane/kaji`, which still points to it. Then delete both npm organizations. This does not depend on the steps above.

`inputFingerprint` stores private input in plain text. Decide separately whether it should become a hash.

## Next

The steps under "Remaining", in order. Add the `CLOUDFLARE_API_TOKEN` secret only after step 4.
