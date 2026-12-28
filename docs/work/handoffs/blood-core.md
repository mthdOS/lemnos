# feat/blood-core

State: VERIFY
Branch: `feat/blood-core`
Owner: implementation
Base SHA: `8cdc283` (the tip of `feat/agent-swarm`)
Head SHA: the tip of this branch

## Goal

Keep Parade's rules once, in Blood, compiled to WebAssembly, with a TypeScript and a Rust package around them. Let a task in a swarm wait for a person's approval without holding a worker.

## Decisions

- `docs/decisions/0002-one-set-of-rules-in-blood.md` records the design and the alternatives.
- Approval lives on `createSwarm({ approve })` and `swarm.decide()`, and not on `createParade()`, whose caller waits for the result.
- A worker that finds a line it cannot read leaves that run to others, instead of skipping the line.

## Changed

- New: `packages/blood`, `packages/rs`, `swarm.decide()`, and the `approve` option of `createSwarm()`.
- The published TypeScript API is otherwise the same.
- Fixed: `memoryStore()` treated the principal `a:b` with the key `c` as the principal `a` with the key `b:c`.
- Fixed: a cut emoji in a saved result is repaired.
- New workflows: `rust-package.yml`, `swarm.yml`. All workflows compile the rules first.

## Invariants

Two added to `docs/invariants.md`: an approval covers one exact action, and a worker never guesses what a line means.

## Verification

`docs/playbooks/development.md` lists the commands. Results on 2026-12-28, in one Linux container:

- The rules: 46 tests. One plays more than 500,000 orders of three workers and one person. Another plays 400 random swarms with accidents.
- TypeScript: 225 tests, also against an Ursula server. Rust: 16 tests.
- Crash tests with TypeScript and Rust workers in one swarm, on one Ursula server and on three with S3 storage: about 880 actions each, while 43 workers and 11 servers were killed in total. No action happened twice, none ran without approval, and every reported success had happened.
- An independent review found 12 problems. 11 are fixed. The fixes have tests but had no further review.

## Remaining

- Rust: `execute` cannot notice that its time limit has passed. There is no store contract, and the crate is not published.
- The new workflows have not run on GitHub yet.
- A server on another machine, and power loss, are not tested.
- Streams are never deleted, and every worker reads every open run in full.

## Next

Review and merge after `feat/agent-swarm`.
