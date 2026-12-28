# 0003: Build the documentation site on Sapling

Status: accepted, 2026-12-28

## Context

Parade's documentation needs a layout, navigation, search, link previews and a Markdown version of every page. None of these is particular to Parade. Its examples and error messages must match code that changes often.

## Decision

1. **The site runs on [Sapling](https://sapling.method.computer),** Method Computer's docs framework. `apps/docs` holds only what is particular to Parade: the pages, their order, the logo and the hosting files.
2. **Sapling is a Git submodule at `apps/docs/sapling`,** because it is not published as a package. The commit that it points to is the version in use.
3. **`apps/docs` is a Bun workspace of its own.** Sapling needs a newer Bun than the published package, and replaces Vite and Vitest for everything in its workspace. The root workspace covers `packages/*` only.
4. **Every example is compiled in CI.** `checks/examples.ts` checks the TypeScript ones and the types on the API pages against `packages/ts/src`. `cargo test` checks the ones on the Rust page. `checks/errors.ts` looks for every documented error message in the source.

## Alternatives

- **An Astro project of our own.** It leaves the layout, search and export to maintain here.
- **Move the pages into Sapling's repository.** A change to the API and its documentation would then need two pull requests.
- **Generate the API pages from the types.** Generated pages list every field and rarely say what happens when a call fails. The check gives the same protection against drift.

## Consequences

- A fresh clone needs `bun run setup` in `apps/docs` before the site runs.
- `bun run format`, `lint` and `typecheck` in the root do not cover the site. `bun run check` in `apps/docs` does.
- Sapling has no tabs, subfolders, or versions of a page. TypeScript is used on every page, and Rust has one page.
