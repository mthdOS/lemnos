# feat/agent-swarm

State: REVIEW
Branch: `feat/agent-swarm`
Worktree: `.claude/worktrees/lemnos-architecture-comparison-33c894`
Owner: implementation
Base SHA: `5966124` (the tip of `refactor/rename-to-parade`)
Head SHA: the tip of this branch

## Goal

Run agents in any number of worker processes that share tasks through streams and carry on when one of them dies.

## Decisions

- `docs/decisions/0001-swarms-on-durable-streams.md` records the design and the alternatives.
- A failed step is tried three times, and a task may take down ten workers at one step before it settles as failed. Both numbers are constants in `swarm/run.ts` and not options, because all workers must apply the same rules to a run.
- `act` resolves with `unknown` instead of stopping the task. The agent can react, and `unknownActions` lists the action either way.

## Changed

- New: `agent()`, `createSwarm()`, `memoryStreams()`, `ursulaStreams()`, and their types.
- `capability()` accepts `recover`, which only swarms use.
- `docs/product.md` no longer says that Parade is not an agent framework.

## Invariants

Four added to `docs/invariants.md`: an action is recorded before it runs, only the stream decides who holds a task, one task has one history, and a run cannot exceed its budget.

## Verification

- `bun run test`, `typecheck`, `lint`, `format:check`, `package:check`, and `package:smoke`.
- `PARADE_URSULA_URL=http://127.0.0.1:4437 bun run test` also checks the stream contract on a running Ursula server.
- `node scripts/crash-test.ts --url http://127.0.0.1:4437 --container <name>` in `packages/ts` kills workers and the server while four runs of 100 tasks are going. It fails if an action happened twice or a reported success did not happen.
- `node examples/ask-the-docs.ts` in `packages/ts` runs a small swarm with a real model.

CI runs the first line only. It has no Ursula server.

Results on 2026-12-28, on one Mac with one Ursula 0.13.0 server:

- 215 tests in 17 files pass. The stream contract passes against Ursula.
- The last crash run did 1,200 actions while 13 workers and the server (3 times) were killed and 6 workers were frozen. No action happened twice, and every reported success had happened. 54 actions ended as `unknown`, all of them in capabilities that cannot be repeated safely.
- About 390 small tasks a second with 100 places in 4 worker processes, before the review fixes.
- An independent review found 17 defects in two rounds. All are fixed. The fixes for the last four have tests but had no further review.

## Remaining

- A swarm cannot wait for a person's approval. Actions that need one are rejected.
- Every worker reads every open run in full. Splitting a large run over several streams was tested in a prototype and is not built.
- Streams are never deleted.
- Not tested: several Ursula servers, workers on separate machines, storage in S3, and power loss.
- The documentation site does not mention swarms yet.

## Next

Review and merge after `refactor/rename-to-parade`.
