# Active work

## Publish Parade

- State: `BLOCKED`, waiting for the account owner
- Goal: Put the package on npm and the documentation online.
- Exit condition: `npm install @mthd/parade` works, and `parade.method.computer` shows the documentation.
- Handoff: `docs/work/handoffs/publish-parade.md`

## Documentation site

- State: `REVIEW`
- Goal: A documentation site on Sapling that covers actions, swarms and Rust, and matches the code.
- Exit condition: The branch is merged.
- Handoff: `docs/work/handoffs/docs-site-rebuild.md`

## Open points

Nobody works on these.

- The Rust crate is not published. It has no store contract, and `execute` cannot notice that its time limit has passed.
- Streams are never deleted, and neither are rows in the Postgres store.
- The Postgres store is not tested behind a connection pooler such as PgBouncer.
- Every worker reads every open run in full. Splitting a large run over several streams was tested in a prototype and is not built.
- Swarms are not tested with workers on separate machines, or under power loss.
- An action that `approve` approved at once is never repeated after a crash, even with `recover: "repeat"`, because that yes is not saved. No test covers it.
