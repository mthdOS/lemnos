# Active work

Three branches are open. Each is based on the one before it.

## `refactor/rename-to-parade`

- State: `REVIEW`
- Goal: Rename the project from Lemnos to Parade.
- Exit condition: PR merged into `main`, worktree removed, branch deleted.
- Handoff: `docs/work/handoffs/rename-to-parade.md`

## `feat/agent-swarm`

- State: `REVIEW`
- Owner: implementation
- Worktree: `.claude/worktrees/lemnos-architecture-comparison-33c894`
- Base: `refactor/rename-to-parade` at `5966124`
- Goal: Run agents in many processes that carry on when one dies.
- Decision: `docs/decisions/0001-swarms-on-durable-streams.md`
- Exit condition: The rename is merged first, then this PR, then the worktree is removed.
- Handoff: `docs/work/handoffs/agent-swarm.md`

## `feat/blood-core`

- State: `VERIFY`
- Owner: implementation
- Base: `feat/agent-swarm` at `8cdc283`
- Goal: One set of rules for TypeScript and Rust, a Rust package, and approvals that a swarm can wait for.
- Decision: `docs/decisions/0002-one-set-of-rules-in-blood.md`
- Exit condition: The two branches above are merged first, then this one.
- Handoff: `docs/work/handoffs/blood-core.md`
