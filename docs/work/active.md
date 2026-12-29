# Active work

## Publish Parade

- State: `BLOCKED`, waiting for the account owner
- Goal: Let CI stage the next version of `@mthd/parade`, and retire the project's earlier names.
- Exit condition: npm accepts a staged version from `publish.yml`, and the earlier domain redirects to `parade.method.computer`.
- Handoff: `docs/work/handoffs/publish-parade.md`

## Open points

Nobody works on these.

- The Rust crate is not published. An application cannot bring its own store, and `execute` cannot notice that its time limit has passed.
- Streams are never deleted, and neither are rows in Postgres.
- Every worker reads every open run in full. Splitting a large run over several streams was tested in a prototype and is not built.
- Swarms are not tested with workers on separate machines, or under power loss.
- Sapling and Compose, which the documentation site uses, have no license file, and this repository is public.
- `AGENTS.md` does not match the code in two places. It says that `streams/` depends only on errors, but `streams/ursula.ts` imports `rules.ts`. It also lists checks that do not exist: `tooling/checks` holds only the one for file length.
