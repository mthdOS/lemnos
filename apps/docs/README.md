# Parade docs

The documentation of Parade, for [parade.method.computer](https://parade.method.computer). It is built with [Sapling](https://sapling.method.computer), a docs framework, from the npm package [`@mthd/sapling`](https://www.npmjs.com/package/@mthd/sapling).

## Run it

You need Bun 1.4.4 and Node.js 24 or later. In this folder:

```bash
bun install
bun run dev
```

The site is at `localhost:4500` and shows your changes as you save them.

## Write a page

Each page is one file in `content/`. It starts with a title and one sentence that says what the page is for. Sapling uses that sentence in search and in link previews. Add the file's name to `docs.config.ts` to give it a place in the menu.

Write for someone who has never seen Parade. Say "you", start with the common case, and use one name for each thing. Sapling's [style guide](https://sapling.method.computer/style) has more.

## The logo

The three arches are agents, one behind the other. The circle in the front arch is the action. The arches behind it can take over when the front one stops. The logo has one colour, `#141414` on light backgrounds and `#f7f7f7` on dark ones.

## Check it

```bash
bun run check
bun run build
```

`check:examples` compiles every TypeScript example against the source of `packages/ts`. It also compares the types in the API pages with the exported ones, and fails if a page documents something that has changed. Names that an example leaves to the reader, such as `payments`, are declared in `checks/globals.ts`.

`check:errors` makes sure that every message on the Errors page is still in the source.

The build stops at a link to a page or heading that does not exist. The examples in `content/rust.mdx` are compiled by `cargo test` in `packages/rs`.

## Put it online

A push to `main` publishes the site with the job `publish-docs` in `.circleci/config.yml`. It needs a Cloudflare API token as `CLOUDFLARE_API_TOKEN` in the CircleCI context `docs`. A release tag publishes it too, because the footer shows the latest release. `wrangler.jsonc` has the address. `public/_redirects` leads addresses that others link to, such as `/docs`, to the right page.
