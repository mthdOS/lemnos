# refactor/rename-to-lemnos

State: REVIEW
Branch: `refactor/rename-to-lemnos`
Worktree: `/Users/enkyuan/Desktop/Projects/kaji/.claude/worktrees/kaji-japanese-translation-e016d6`
Base SHA: `51cb76f4ea01ae617ea2c98853480edf9bfbd46e`
Head SHA: the tip of this branch

## Goal

Rename Kaji to Lemnos, move the docs to `lemnos.method.computer`, remove the examples, and rewrite the docs in plain words.

## Decisions

- The npm package is `@mthd/lemnos`. It replaces `@hiyorios/kaji`, which gets a deprecation notice and no new versions.
- The GitHub repository is `mthdOS/lemnos`.
- Older handoffs keep the Kaji name because they record what was released under it.
- `docs-site.yml` still deploys to `kaji-docs`, the name of the live Cloudflare Pages project.
- `docs/product.md` still excludes workflow orchestration and recovery. Changing that needs its own design decision.

## Changed

- `createKaji` is now `createLemnos`, and `KajiConfigurationError` is now `LemnosConfigurationError`. Runtime behavior is unchanged.
- `packages/ts/src/kaji.ts` is now `lemnos.ts`.
- `examples/`, its CI steps, and the refund example page are gone.
- `docs/architecture.md` now has a drawing of one request and a file list.
- The docs now say that `inputFingerprint` contains the validated input as plain text. They used to call it a hash.
- The homepage wordmark now scales to fit small screens, because `LEMNOS` is wider than `KAJI`.

## Invariants

None changed. Two headings in `docs/invariants.md` have new wording.

## Verification

Run with Bun 1.4.4 before the commit. CI uses 1.3.11.

- `bun run readme:check`, `format:check`, `lint`, `typecheck`, `build`, `package:check`, and `package:smoke` pass.
- `bun run test`: 157 tests in 12 files pass.
- The built homepage has no sideways scroll at 1280, 375, and 320 pixels wide.
- `bun install --frozen-lockfile --ignore-scripts` with Bun 1.3.11 passes.

## Remaining

These need the account owner:

- Create or move the GitHub repository to `mthdOS/lemnos`. Links to it fail until then.
- Publish `@mthd/lemnos` and add a trusted publisher for `publish.yml`. The install command in the docs fails until then.
- Add `lemnos.method.computer` to the `kaji-docs` Pages project and redirect `kaji.build`.
- Deprecate `@hiyorios/kaji` on npm.

`inputFingerprint` stores private input in plain text. Decide separately whether it should become a hash.

## Next

Review the branch independently, then open a pull request into `main`.
