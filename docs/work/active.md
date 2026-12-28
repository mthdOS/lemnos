# Active work

## Rename to Parade

- State: `BLOCKED`, waiting for the account owner
- Goal: Publish the package and the docs site under the new name. The code is renamed and merged.
- Exit condition: `@mthd/parade` is on npm, and `parade.method.computer` shows the docs.
- Handoff: `docs/work/handoffs/rename-to-parade.md`, and `docs/work/handoffs/release-0.4.0.md` for the package

## Open points

Nobody works on these yet.

- The Rust crate is not published. It has no store contract, and `execute` cannot notice that its time limit has passed.
- Streams are never deleted, and neither are rows in the Postgres store.
- The Postgres store is not tested behind a connection pooler such as PgBouncer.
- Every worker reads every open run in full. Splitting a large run over several streams was tested in a prototype and is not built.
- Swarms are not tested with workers on separate machines, or under power loss.
- The documentation site does not mention swarms, approvals, or Rust.
