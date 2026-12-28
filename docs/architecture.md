# Architecture

Parade is a library that runs inside your process. It has two entry points:

- `createParade()` runs one action. It needs no server.
- `createSwarm()` runs agents in any number of processes. It keeps its state in streams on a server such as Ursula, and runs each action the same way as `createParade()`.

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
  D["database store<br/>you write it<br/>for production"]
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
W -->|today| M
W -.->|production| D
W --> Z
classDef todo stroke-dasharray: 5 5
class C,X,E,D todo
```

The drawing leaves out four rules:

- Parade checks the abort signal between steps until `execute` starts. If a check finds an abort, the call returns `cancelled`. A repeated call that stops waiting for the original returns `unknown`.
- Parade compares repeated requests by `inputFingerprint`. This string holds the capability name and the validated input as plain text. It is not a hash.
- If the store cannot save an outcome, the caller gets `unknown`.
- If the process stops after a claim and before the outcome is saved, Parade does not resume the request. The claim stays open in a database store until your code settles it.

## A swarm

```mermaid
flowchart LR
A["your app<br/>swarm.start()"]
subgraph S["Streams"]
  L["runs<br/>which runs are open"]
  R["run-…<br/>tasks, claims, budget"]
  T["task-…<br/>saved steps, actions"]
  H["worker-…<br/>a sign of life"]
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
```

What happens when something goes wrong:

| Event | What Parade does |
| --- | --- |
| A worker dies or freezes | Its own stream stops growing. After `silentAfterMs`, another worker claims the task and continues after the last saved step. |
| The frozen worker wakes up | Its lines no longer count, and its attempt stops. |
| A step throws, or takes longer than `stepTimeoutMs` | The task is tried again. After three failures at the same step it settles as failed. |
| A task takes ten workers down at the same step | The task settles as failed. |
| An action's outcome is lost | `recover` decides. Without it, the outcome is `unknown`. |
| The budget is spent | The task that needed more settles as failed, and the run winds down. |
| The stream server is unreachable | Workers keep trying and carry on when it returns. |
| A worker is stopped with `stop()` | It hands its tasks back at their next step. |

A parent that delegates does not occupy a worker while it waits. It becomes ready again when its last child settles.

## Files

Everything is in `packages/ts/src/`.

| File | Contents |
| --- | --- |
| `index.ts` | Public exports only |
| `parade.ts` | `createParade()`, which checks its options and calls `execution/execute.ts` |
| `capability.ts` | `capability()`, which defines one action |
| `schema.ts` | Input validation through Standard Schema |
| `errors.ts` | `knownFailure()` and configuration errors |
| `execution/` | The steps for one request, with approval, signals, and result types |
| `store/` | The store contract, input fingerprints, and `memoryStore()` |
| `streams/` | The stream contract, `memoryStreams()`, `ursulaStreams()`, and joined writes |
| `swarm/agent.ts` | `agent()`, and the `Task` that an agent works through |
| `swarm/swarm.ts` | `createSwarm()`: starts runs and workers |
| `swarm/run.ts` | The rules that turn a run's lines into its state |
| `swarm/live-run.ts` | One run as this process sees it |
| `swarm/worker.ts` | Claims tasks, shows signs of life, and takes over from silent workers |
| `swarm/attempt.ts` | One worker's attempt at one task: steps, time limit, budget |
| `swarm/task-log.ts` | A task's saved steps and actions |
| `swarm/act.ts` | One action that an earlier attempt may have started |

`AGENTS.md` lists which of these may import the others. `docs/invariants.md` lists the guarantees that every change must keep.
