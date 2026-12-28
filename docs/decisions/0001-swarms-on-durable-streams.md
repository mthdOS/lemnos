# 0001: Run swarms on durable streams

Status: accepted, 2026-12-28

## Context

Teams that run many agents at once, such as software factories, need three things that agent frameworks usually leave to them: sharing work between machines, carrying on after a machine dies, and not repeating side effects while doing so. The usual answer is an agent framework for the model loop plus a workflow engine or a queue and a database for the rest.

Checking and recording one action does not settle who runs an agent, where its progress is kept, or what happens to an action when its machine dies.

## Decision

Parade runs agents as well as actions. An agent's work is split into tasks, and any number of worker processes share them. All state is kept in append-only streams.

1. **The order of a stream is the only authority.** Workers claim a task by appending a line, and the first valid claim wins. There is no lock service and no coordinator, and claims never compare clocks between machines. Only the expiry of an approval does.
2. **A takeover names the claim it replaces.** It counts only while that claim still holds the task. A worker counts as silent when its own stream stops growing, measured on the observer's clock.
3. **Finished steps are saved, and a new attempt replays them.** Agent code is ordinary TypeScript or Rust. In return it must make the same calls in the same order on every attempt. Attempts are numbered, and once a later one has begun, an earlier one can no longer save steps or start actions.
4. **An action is recorded before it runs.** After a crash, the capability's `recover` says what is safe: repeat it with the same key, or ask the service. Without `recover`, the outcome stays `unknown`.
5. **Actions in a swarm use the execution path of `parade.execute()`.** There is no second path that could skip a check.
6. **The budget is taken before a step starts,** so a run cannot overspend, even when workers die.
7. **`Streams` has three operations,** and an optional fourth, `writer`, that joins an append and the read after it. On Ursula it takes one request instead of two, because the receipt of a write says whether anyone else wrote in between. In TypeScript it is an interface that an application can implement. The durable implementation that Parade ships is [Ursula](https://github.com/tonbo-io/ursula), an open-source stream server that can replicate every write to several machines.

## Alternatives

- **A database table as a queue.** It works, but every worker polls, and claims contend on the same rows. Following a stream gives every worker the same state without polling.
- **Building on Temporal or another workflow engine.** It already has replay, but it is a second system to run, and it leaves outcomes such as `unknown`, budgets, and authorization to the application.
- **Saving a conversation instead of steps.** This ties Parade to one kind of agent loop and one message format.

## Consequences

- Agent code that asks for a step with another name on a later attempt fails its task with an error that names the step. Parade does not notice other differences.
- Every worker reads every line of every open run. This is simple and fast for runs of thousands of tasks. Larger ones will need a run split over several streams.
- Ursula 0.13 has no login of its own and needs a proxy in front of it. Without cold storage it holds at most 64 MB per stream group.
- Parade never deletes a stream.
- `parade.execute()` does not need a stream server.
