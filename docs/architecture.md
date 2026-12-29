# Architecture

Parade is a TypeScript framework for running agent swarms, with a Rust version. It is a library that runs inside your process. It has two entry points, named here as in TypeScript:

- `createParade()` runs one action. It needs no server.
- `createSwarm()` runs agents in any number of processes. It keeps its state in streams, in Postgres or on an Ursula server, and runs each action the same way as `createParade()`.

## One action

Each `parade.execute()` call takes one request through the steps below.

Solid boxes are in the package. You provide the dashed boxes.

```mermaid
flowchart TB
subgraph A["Parade, one request (solid = in the package, dashed = you provide)"]
  C["caller<br/>agent, API or job<br/>input, who and key"]
  V["validate<br/>your schema checks<br/>the input"]
  K["claim<br/>action, who and key<br/>seen before?"]
  T["throws<br/>invalid input<br/>nothing saved"]
  Q["no second run<br/>saved result, failed<br/>if input changed"]
end
subgraph G["Checks (new requests only)"]
  H["authorize<br/>your rules<br/>only true passes"]
  P["approve<br/>if the action asks<br/>your approver says"]
  N["did not run<br/>denied, rejected<br/>or cancelled"]
end
subgraph R["Run (at most once)"]
  X["execute<br/>your function gets<br/>input, key, signal"]
  E["provider<br/>payments, email"]
  O["outcome<br/>succeeded, failed<br/>unknown if unsure"]
end
subgraph S["Save"]
  W["record<br/>one final outcome<br/>never overwritten"]
  M["memoryStore<br/>one process<br/>lost on restart"]
  D["postgresStore<br/>shared by all processes<br/>for production"]
  Z["result<br/>status and IDs<br/>back to the caller"]
end
C --> V
V -->|invalid| T
V -->|valid| K
K -->|yes| Q
K -->|no| H
H -->|no| N
H -->|yes| P
P -->|no| N
P -->|yes| X
X -.->|side effect| E
X -->|returns or throws| O
O --> W
N --> W
W -->|development| M
W -->|production| D
W --> Z
classDef todo stroke-dasharray: 5 5
class C,X,E todo
```

The drawing leaves out four rules:

- Parade checks the abort signal between steps until `execute` starts. If a check finds an abort, the call returns `cancelled`. A repeated call that stops waiting for the original returns `unknown`.
- Parade compares repeated requests by `inputFingerprint`. This string holds the capability name and the validated input as plain text. `postgresStore` saves only a hash of it.
- If the store cannot save an outcome, the caller gets `unknown`, whatever the outcome was.
- If the process stops after a claim and before the outcome is saved, Parade does not resume the request. `postgresStore` notices that the process is silent, and answers repeated requests with `unknown`.

## A swarm

```mermaid
flowchart LR
A["your app<br/>swarm.start()"]
subgraph S["Streams"]
  L["runs<br/>which runs are open"]
  R["run-…<br/>tasks, claims, budget"]
  T["task-…<br/>saved steps, actions"]
  H["worker-…<br/>a sign of life"]
  P["limits<br/>who has which place"]
end
subgraph W["Worker process, any number"]
  F["live run<br/>follows the run"]
  C["claim<br/>first line wins"]
  X["attempt<br/>runs your agent"]
  E["execute<br/>the path above"]
end
A --> L
A --> R
L --> F
R --> F
F --> C
C --> R
C --> X
X --> T
X -->|act| E
E --> T
W --> H
P --> C
W --> P
```

What happens when something goes wrong:

| Event | What Parade does |
| --- | --- |
| A worker dies or freezes | Its own stream stops growing. After `silentAfterMs`, another worker claims the task and continues after the last saved step. |
| The frozen worker wakes up | Its lines no longer count, and its attempt stops. |
| A step throws, or takes longer than `stepTimeoutMs` | The task is tried again. After three failures at the same step it settles as failed. |
| A step throws `tryLater()` | The task waits without a worker, and any worker tries the step again after the pause. It counts as no failure until `forAtMostMs` has passed. |
| A task takes ten workers down at the same step | The task settles as failed. |
| An action's outcome is lost | `recover` decides. Without it, the outcome is `unknown`. |
| The budget is spent | The task that needed more settles as failed, and the run winds down. |
| A run holds lines from a later version of Parade | Workers that cannot read them hand its tasks back, report it to `onError`, and work on other runs. |
| The stream server is unreachable | Workers keep trying and carry on when it returns. |
| Another server of an Ursula cluster takes over a stream | Ursula does not end the old connection. A process that writes to the run notices within about 2 seconds. Any other can take up to 30 seconds to see something new there, such as a task, an answer to an approval, or the result in `run.outcome()`. |
| An action waits for a person | The task waits without a worker. The answer, or its expiry, makes it ready again. |
| A task has places of shared limits, and its worker dies | The task keeps them, and the next worker continues with them. |
| A limit is lowered while it is in use | Whatever has a place keeps it. Nobody gets one until few enough are left. |
| A step has a place for a call, and its worker dies | The others give the place back once the worker has been silent for too long. |
| A worker dies before it has asked for places or given them back | The other workers notice at their next sign of life, and do it. |
| A worker is stopped with `stop()` | It hands its tasks back at their next step. |

A parent that delegates does not occupy a worker while it waits. It becomes ready again when its last child settles.

## Rules and hosts

The rules live once, in `packages/blood`, and are compiled to one WebAssembly module. They take an event, such as "the read returned these lines", and answer with what to do next, such as "append this line" or "run the action". They never do anything themselves.

A host does what they ask: it calls your functions, sends requests, and keeps time. `packages/ts` and `packages/rs` are the two hosts. Their workers can share one swarm, because the same rules read and write its streams. `docs/decisions/0002-one-set-of-rules-in-blood.md` gives the reasons.

## Files

The rules, in `packages/blood/`:

| File | Contents |
| --- | --- |
| `action.blood` | One action: the steps of the first drawing |
| `claims.blood` | What `memoryStore()` remembers |
| `input.blood` | How an input is spelled, so that equal inputs compare as equal |
| `ursula.blood` | Requests to Ursula, and what to do when one fails |
| `postgres/store.blood` | The Postgres store's queries, and what to do when one fails |
| `postgres/streams.blood` | The same for streams in Postgres, and who gets told about new lines |
| `swarm/run.blood` | The state of a run: tasks, claims, budget, approvals |
| `swarm/limits.blood` | The state of all shared limits: sizes, who has a place, and who is next |
| `swarm/lines.blood` | Lines as a host passes them on, which a later version may have written |
| `swarm/task/protocol.blood` | What an attempt is told, and what it asks for |
| `swarm/task/attempt.blood` | One attempt at one task |
| `swarm/task/steps.blood` | The attempt's agent and its steps |
| `swarm/task/actions.blood` | The attempt's actions: at most once, approved, and recovered |
| `swarm/task/waits.blood` | What the attempt does when a step cannot be done yet |
| `swarm/task/history.blood` | A task's saved steps and actions |
| `swarm/worker/worker.blood` | What a worker is told and asks for, and the runs it follows |
| `swarm/worker/tasks.blood` | Which tasks a worker claims |
| `swarm/worker/places.blood` | When a worker asks for places of shared limits for tasks and steps, and gives them back |
| `swarm/worker/writes.blood` | Which lines a worker writes together |
| `swarm/worker/watch.blood` | A worker's signs of life, and when it takes over from others |
| `exports.blood` | The functions that hosts call |

The hosts, in `packages/ts/src/` and `packages/rs/src/`:

| TypeScript | Rust | Contents |
| --- | --- | --- |
| `index.ts` | `lib.rs` | Public exports only |
| `parade.ts` | `parade.rs` | Runs one action |
| `capability.ts` | `capability.rs` | Defines one action |
| `schema.ts` | | Input validation through Standard Schema. Rust uses its types. |
| `errors.ts`, `execution/` | `execute.rs`, `outcome.rs` | Calls the application's functions for one request, and its result |
| `store/` | `store/`, `input.rs` | Outcomes in memory and in Postgres, and input fingerprints. In TypeScript also the store contract. |
| `rules.ts` | `rules.rs` | Loads and calls the module |
| `streams/` | `streams/` | Streams in memory, in Postgres and on Ursula |
| `postgres.ts` | `postgres.rs` | Runs one query for the store and the streams, with a time limit |
| `swarm/swarm.ts`, `swarm/approval.ts` | `swarm/mod.rs` | Starts runs, and answers approvals |
| `swarm/agent.ts` | `swarm/agent.rs` | An agent, and the `Task` it works through |
| `swarm/limits.ts` | `swarm/limits.rs` | Checks the limits of a swarm, and what a new task or a step needs |
| `swarm/worker.ts` | `swarm/worker.rs` | Does what the worker's rules ask |
| `swarm/attempt.ts` | `swarm/attempt.rs`, `swarm/action.rs` | Does what an attempt's rules ask |
| `swarm/protocol.ts` | `swarm/protocol.rs` | The events and requests that pass between rules and host |

`AGENTS.md` lists which of these may import the others. `docs/invariants.md` lists the guarantees that every change must keep.
