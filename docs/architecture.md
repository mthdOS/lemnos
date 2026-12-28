# Architecture

Lemnos is a library that runs inside your process. It has no server, queue, or background worker. Each `lemnos.execute()` call takes one request through the steps below.

Solid boxes are in the package. You provide the dashed boxes.

```mermaid
flowchart TB
subgraph A["Lemnos, one request (solid = in the package, dashed = you provide)"]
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

- Lemnos checks the abort signal between steps until `execute` starts. If a check finds an abort, the call returns `cancelled`. A repeated call that stops waiting for the original returns `unknown`.
- Lemnos compares repeated requests by `inputFingerprint`. This string holds the capability name and the validated input as plain text. It is not a hash.
- If the store cannot save an outcome, the caller gets `unknown`.
- If the process stops after a claim and before the outcome is saved, Lemnos does not resume the request. The claim stays open in a database store until your code settles it.

## Files

Everything is in `packages/ts/src/`.

| File | Contents |
| --- | --- |
| `index.ts` | Public exports only |
| `lemnos.ts` | `createLemnos()`, which checks its options and calls `execution/execute.ts` |
| `capability.ts` | `capability()`, which defines one action |
| `schema.ts` | Input validation through Standard Schema |
| `errors.ts` | `knownFailure()` and configuration errors |
| `execution/` | The steps for one request, with approval, signals, and result types |
| `store/` | The store contract, input fingerprints, and `memoryStore()` |

`AGENTS.md` lists which of these may import the others. `docs/invariants.md` lists the guarantees that every change must keep.
