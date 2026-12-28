# Active work

Two branches are open. The second is based on the first.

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
