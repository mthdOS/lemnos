# 0005: Limit calls separately from tasks

Status: accepted, 2026-12-29

## Context

Model providers limit how many calls run at once, how many start in a second, or both. A limit for whole tasks (0004) does not fit: a task that reads, thinks, tests and waits for a person would keep its place at the model all the time. Without a limit, each worker finds out by being refused, and `tryLater()` can only repeat the call.

## Decision

1. **A step can need places too, and has them only while it runs.** It uses the same stream and the same line of who is next as tasks do.
2. **A limit is for tasks or for calls, and never for both.** A step that waits keeps its worker busy. If it could wait for a task's place, all workers could be full of such steps while the task with the place finds no worker. Steps only wait for steps that run already, and those end by themselves.
3. **`calls` counts calls at once, and `perSecond` counts starts.** Few calls at once can still be many in a second when each is short, and slow calls can pile up below any rate. A limit can have both.
4. **Calls are spread evenly over a second.** Time in which nobody called is not saved up. Every call gets its moment when it gets its place, so workers need not talk about it again.
5. **The time comes from the lines in the stream, and only differences count.** Each worker writes the time of its own clock in front of its lines. Clocks that show different times therefore do no harm.
6. **A silent worker loses the places of its calls before its task is taken over.** The others may all be waiting for that place, and then nobody would have room to take over. If the worker wakes up while its step still waits, the step asks again.

## Alternatives

- **Giving up the worker while a step waits.** The worker could do other tasks, but each call would then cost two more writes to the run, and the agent's code would run again from its start.
- **A number of calls that is filled up every second.** All of them could start at the same moment, at the end of one second and again at the start of the next.
- **Reading a provider's headers.** They differ per provider, and some have none. `tryLater()` still covers a provider that refuses a call.

## Consequences

- A step with needs starts after one write to ask for its place, and one to give it back follows. The writes of one worker go together while another is on its way.
- A step that waits takes up one of its worker's `concurrency`.
- A pause in one process can let calls start late and closer together. A limit just below the provider's leaves room for that.
- An action in `act()` cannot need a limit yet.
