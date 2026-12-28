# claude/docs-site-rebuild-b1baf5

State: REVIEW
Base SHA: `41f51cf` (`main`)
Head SHA: the tip of this branch

## Goal

Give Parade a documentation site on Sapling that covers actions, swarms and Rust, and says only what the code does.

## Decisions

- The site uses Sapling as a Git submodule and deploys to Cloudflare as the Worker `parade-docs`. See `docs/decisions/0003-docs-site-on-sapling.md`.
- The pages describe TypeScript. Rust has one page, because its crate can't save single actions in a database.
- The first page and the README share their opening. The quickstart has the same code as the README.
- The site has its own lockfile and Bun version, so it isn't a workspace of the root `package.json`.

## Changed

- `apps/docs` has 20 new pages, two diagrams, and redirects from the addresses of the earlier site.
- `apps/docs/checks` compiles every TypeScript example against `packages/ts/src`, compares the error messages with the source, and compares the SQL of the Postgres table with `docs/api.md`. `cargo test --doc` compiles the examples on the Rust page.
- `docs/architecture.md`, `docs/api.md`, `docs/product.md`, `docs/invariants.md`, the decisions and the release playbook match the code.

## Invariants

- None changed.

## Verification

In `apps/docs`:

- `bun run check`: passes, with 57 examples and 31 error messages.
- `bun run build`: passes. It stops on links that lead nowhere.
- Home, How it works, Save requests, Errors and the 404 page were looked at in a browser. No page scrolls sideways at 375 pixels.

In the repository root:

- `bun run readme:check`, and `format:check` and `lint` in `packages/ts`: pass.
- `cargo test --doc` in `packages/rs`: passes, with an empty stand-in for the compiled rules.
- The SQL on the page Save requests, and its tests for a store, ran against `postgresStore()` on PGlite.
- `typecheck` and `test` in `packages/ts` weren't run. They need the Blood compiler, which wasn't installed.

## Remaining

- The submodule `apps/docs/sapling` isn't committed, and `.gitmodules` has no entry for it. CI can't build the site until both are. The site was built with Sapling `da1c10a`.
- Sapling and Compose have no license file, and this repository is public.
- In Safari's dark mode, the tab icon is dark on a dark tab. Safari ignores `prefers-color-scheme` inside an SVG icon, and `/favicon-32x32.png` is dark too. Sapling makes the icon links, so the fix belongs there. Update the submodule when Sapling has it, and list this in the pull request until then.
- `AGENTS.md` doesn't match the code in three places. `streams/ursula.ts` imports `rules.ts`. `execution/` imports `rules.ts` and `store/fingerprint.ts`. `tooling/checks`, `packages/py` and `packages/go` are empty.
- If someone deletes the streams of a run that has ended and starts the same `runId` again, workers that start later ignore it. The page Set up Ursula warns about it.
- `ursulaStreams()` accepts capital letters in `bucket`, and Ursula refuses them.
- When the names of the bucket and a task's stream are longer than 122 characters together, workers try forever and the run never ends.

## Next

Add the submodule from the repository root, then commit `.gitmodules` and `apps/docs/sapling`:

```bash
git submodule add --force https://tangled.org/did:plc:neimuwoakw4fgx5alfzrz7gj apps/docs/sapling
```
