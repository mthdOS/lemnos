# release/0.4.0

State: DONE. `@mthd/parade@0.4.0` is on npm, built from `fe34646`, which has the tag `v0.4.0`.
Goal: The first version of `@mthd/parade` on npm.

## Release notes

The first release of Parade, a TypeScript framework for running agent swarms.

- **Swarms.** You write each agent with `agent()`. `createSwarm()` runs them on your own compute and saves the result of every step. If a server crashes, another continues from the saved state. A budget limits each run.
- **Actions.** `capability()` and `createParade()` run your functions with your rules: who may call them, and when a person has to approve. An action runs at most once for each idempotency key, unless you have said that a swarm may safely repeat it. When nobody can tell whether it happened, the outcome is `unknown`.
- **Approvals that can wait.** In a swarm, an action can wait days for a person without occupying a worker.
- **Storage.** `postgresStore()` for single actions, `ursulaStreams()` for swarms, and versions in memory for development.

### Known limits

- Rows and streams are never deleted.
- Swarms are not tested with workers on separate machines.
- The Rust version is not published yet.

### Coming from Kaji

Parade was called Kaji up to 0.3.2. Install `@mthd/parade`, and rename `createKaji` to `createParade` and `KajiConfigurationError` to `ParadeConfigurationError`. The API for single actions is otherwise the same.

## Decisions

- 0.4.0, because Kaji's last version was 0.3.2 and this one adds new exports.
- `homepage` points to GitHub until `parade.method.computer` is live.
