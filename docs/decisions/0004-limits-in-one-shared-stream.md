# 0004: Keep shared limits in one stream that every worker reads

Status: accepted, 2026-12-29

## Context

Some work must not happen too often at once: two tasks that edit the same file, or more checks than a build server can take. A worker's `concurrency` only counts its own tasks. Until now an application had to add a lock service, and had to work out itself what happens to a lock when its worker dies.

## Decision

1. **One stream, `limits`, holds who has which place, for all runs.** Its lines declare a limit, ask for places, and give them back. Every worker applies the same lines in the same order, so all agree on who is next, as they do for tasks.
2. **Places belong to a task, not to a worker.** A task has all of them before it is claimed for the first time, and keeps them until it settles: when its worker dies, while it waits for a person, and while its helpers run. A task that fails for good gives them back at once.
3. **First come, first served, in the order of the limits.** A task takes all places of the first limit together, then those of the next. A helper may only need limits that come after those of the tasks that wait for it. Without these two rules, tasks could wait for each other forever.
4. **The needs of a task are worked out once, where it is created,** and saved in the run's stream. Workers cannot disagree about them.
5. **The size of a limit lives only in the stream.** The first declaration counts. A worker that was given another size reports it.
6. **A run gives back all its places before it is marked as ended.** No worker looks at a run after that, so the places would stay taken.
7. **A line of a new kind, `uses-limits`, comes first in every run of a swarm that has limits.** An older worker would ignore the needs of a task, and would create tasks without any. It cannot read an unknown kind of line, so it leaves the run alone.

Whoever creates or settles a task writes the line about its places. If that worker dies first, the others see what is missing at their next sign of life, and write it.

## Alternatives

- **A lock with a time limit.** It is lost when work takes longer than expected, and two tasks then edit the same file.
- **A limit per run, in the run's stream.** It needs no second stream, but files and build servers are shared between runs.
- **Taking all places at once, whenever all are free.** A task that needs many would wait for as long as others keep taking one of them.

## Consequences

- A task with needs starts after two more writes: one to create it and one to ask for its places. Swarms without limits read and write nothing more than before.
- A worker that was frozen can still be in the middle of a step when another worker has taken over its task. The place then has two users until the frozen one notices. Work that cannot bear that needs a check in the service itself.
- Parade does not see what a task really touches. An agent that edits a file it did not name is not stopped, and `file:src` has nothing to do with `file:src/a.ts`.
- The stream is never shortened. It grows by two short lines per task that has needs, and one per worker and run.
