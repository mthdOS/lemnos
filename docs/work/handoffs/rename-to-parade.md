# refactor/rename-to-parade

State: REVIEW
Branch: `refactor/rename-to-parade`
Worktree: `.claude/worktrees/lemnos-name-meaning-c3d114`
Base SHA: `5d6a00411f1a80834c96a962264a8d4e729acd8d`
Head SHA: the tip of this branch

## Goal

Rename Lemnos to Parade.

## Decisions

- The name is a plain, short English word, like the other Method repositories (`glide`, `sweep`, `pages`). Lemnos was a Greek place name that readers had to look up.
- The name stays Parade even though Paradev (ParadevAI/Paradev), a popular open-source orchestrator for coding agents, has a similar one.
- The npm package is `@mthd/parade`, the GitHub repository is `mthdOS/parade`, and the docs site is `parade.method.computer`.
- `@mthd/lemnos` was never published, so it needs no deprecation notice.
- Older handoffs keep the names Kaji and Lemnos because they record work done under them.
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
2. Rename the GitHub repository from `mthdOS/lemnos` to `mthdOS/parade`.
3. Choose the first `@mthd/parade` version. It cannot be 0.3.2, because the tag `v0.3.2` already marks a Kaji release.
4. Publish `@mthd/parade` by hand once, then add a trusted publisher for `publish.yml` in `mthdOS/parade`. The workflow cannot stage a package that does not exist yet.
5. Add `parade.method.computer` to the `kaji-docs` Pages project.
6. Deploy the docs, then redirect `kaji.build`. Before steps 2, 4, and 5 are done, the site's install command and links would fail. Merging to `main` deploys the docs automatically if the `CLOUDFLARE_API_TOKEN` secret is set.
7. Deprecate `@hiyorios/kaji` on npm.

## Next

Merge the pull request after step 5.
