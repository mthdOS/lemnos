# Examples

Four jobs that go wrong in production, each in its own way:

| Example                                               | The hard part                                              |
| ----------------------------------------------------- | ---------------------------------------------------------- |
| [Migrate code](#1-migrate-code-across-packages)       | Many agents work apart, and one decision needs all of them |
| [Recover a backfill](#2-recover-a-backfill)           | A worker dies halfway                                      |
| [Investigate an incident](#3-investigate-an-incident) | The work is only discovered along the way                  |
| [Provision databases](#4-provision-databases)         | Nobody knows whether a request went through                |

They run on fixtures and need no accounts. Short functions stand in for the model, so every run prints the same.

```sh
npm install # In this folder, with Node.js 22.18 or newer.
```

`bun run examples:check` in `packages/ts` installs this folder from scratch, runs every command below, and compares what it prints. It skips a command if its server is not set.

## 1. Migrate code across packages

A client library changes `send(to, text)` to `send({ to, text })`, and three of four packages call it. A lead finds the callers and gives each to a migrator, which edits the code, tests it, and may repair it once. Code that passes becomes a pull request. The new version is released only if every package passed and a person says yes.

```bash
node migrate.mjs
```

```text
┌─────────┬──────────┬────────┬─────────┬───────────────────────────┐
│ (index) │ name     │ passed │ attempt │ note                      │
├─────────┼──────────┼────────┼─────────┼───────────────────────────┤
│ 0       │ 'api'    │ true   │ 1       │ 'pull request: succeeded' │
│ 1       │ 'sdk'    │ false  │ 2       │ 'got "ana: undefined"'    │
│ 2       │ 'worker' │ true   │ 2       │ 'pull request: succeeded' │
└─────────┴──────────┴────────┴─────────┴───────────────────────────┘
release: blocked
{ edits: 5, tests: 6, pulls: 2, releases: 0 } budget used: 17
```

**The failure:** the sandbox crashes once, during the first test of `api`. Only that test runs again: six tests for five edits. `sdk` still fails after its repair, so the release is blocked, but the other two pull requests are ready.

**The recovery:** finish `sdk` by hand, as in this command. Now the version is released, once, although CI sends the job twice.

```bash
sed 's/(client, to) => client.send({ to })/(client, to, text) => client.send({ to, text })/' migrate.mjs > fixed.mjs && node fixed.mjs
```

```text
┌─────────┬──────────┬────────┬─────────┬───────────────────────────┐
│ (index) │ name     │ passed │ attempt │ note                      │
├─────────┼──────────┼────────┼─────────┼───────────────────────────┤
│ 0       │ 'api'    │ true   │ 1       │ 'pull request: succeeded' │
│ 1       │ 'sdk'    │ true   │ 2       │ 'pull request: succeeded' │
│ 2       │ 'worker' │ true   │ 2       │ 'pull request: succeeded' │
└─────────┴──────────┴────────┴─────────┴───────────────────────────┘
release: succeeded
{ edits: 5, tests: 6, pulls: 3, releases: 1 } budget used: 19
```

**The limit:** all agents of a run share its budget. If it is too small, they stop, and nothing is released.

```bash
sed 's/budget: 50/budget: 12/' migrate.mjs > poor.mjs && node poor.mjs | tail -2
```

```text
release: blocked
{ edits: 5, tests: 3, pulls: 0, releases: 0 } budget used: 12
```

- **Without Parade:** a script starts one agent per package with `Promise.all`, and loops twice over editing and testing.
- **Where that gets difficult:** the edits take minutes and cost money. When the script dies, they are gone, or it needs a table of what was done. When CI starts it twice, there are two pull requests per package. A limit on the cost has to count over all agents.
- **What Parade does:** it saves each edit and test, repeats only what failed, runs a job once per `runId`, counts one budget, and asks before the release.
- **What stays yours:** the model, the sandbox, the tests, and the decision that one failure blocks the release. `node:vm` is no sandbox for code you don't trust.

_Based on [Stripe's coding agents](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents), which get at most two rounds of CI before a person takes over. Dividing one change among several agents is our addition._

### Interrupt an Express upgrade

The [npm example](../README.md#can-we-ship-the-express-5-upgrade) compares eight requests against three local handlers using Express 4 and Express 5. The [route manifest](express/routes.json) lists the paths. Both servers bind to loopback on ephemeral ports. The rewrite rules cover only these route patterns.

```bash
node rollout.mjs
```

```text
storefront: GET /: 200 shop -> 404 not found | staged /{*splat}
orders: staged /orders{/:id}
downloads: GET /files/manual.pdf: 200 manual.pdf -> 200 missing key | review
Baselines: 3 | Candidates: 4 | Budget: 12/20
```

Add `--out candidates` to keep the staged route files and the per-service event log. The directory must be new. Without that flag the example checks the files and removes its temporary directory.

For the recovery run, set `PARADE_POSTGRES_URL` to a disposable [Postgres database](#2-recover-a-backfill) where you can create schemas. Each run leaves a new `routes_` schema with its event history. Worker one kills itself with `SIGKILL` after receiving the first candidate’s responses. The replacement runs on the same host and shares the output directory. Expect a pause of several seconds while it waits for the first worker’s claim to expire.

```bash
PARADE_POSTGRES_URL="$PARADE_POSTGRES_URL" node rollout.mjs --crash
```

```text
Worker 1: SIGKILL during Express 5 probe
storefront: GET /: 200 shop -> 404 not found | staged /{*splat}
orders: staged /orders{/:id}
downloads: GET /files/manual.pdf: 200 manual.pdf -> 200 missing key | review
Baselines: 3 | Candidates: 5 | Budget: 13/20
```

Try changing the downloads handler in [express/http.mjs](express/http.mjs) to read `req.params[0] ?? req.params.splat?.join("/")`. The two file requests now match and the example stages a third route. Check how your own clients encode file keys before adopting that change.

## 2. Recover a backfill

Twelve orders move to a new format in four partitions. Worker 1 kills itself with `SIGKILL` during its second partition, after it saved what it read. Worker 2 starts and takes over about six seconds later. Every process writes to one log, which is where the counts come from.

Start [Postgres](https://parade.method.computer/postgres) or [Ursula](https://parade.method.computer/ursula), for example with `docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=secret postgres:17`, and set its address:

```sh
export PARADE_POSTGRES_URL=postgres://postgres:secret@127.0.0.1:5432/postgres
```

```bash
node backfill/run.ts $PARADE_POSTGRES_URL
```

```text
worker 1: SIGKILL during convert
worker 2: finished
plan: needed 1, ran 1
read: needed 4, ran 4
convert: needed 4, ran 5
write: needed 4, ran 4
orders: 12 in, 12 out
total: 69 in, 69 out
```

Saved steps are read back, and only the interrupted one repeats. **A write can repeat too**, if the worker dies after it wrote and before that was saved:

```bash
node backfill/run.ts $PARADE_POSTGRES_URL --kill write
```

```text
worker 1: SIGKILL during write
worker 2: finished
plan: needed 1, ran 1
read: needed 4, ran 4
convert: needed 4, ran 4
write: needed 4, ran 5
orders: 12 in, 12 out
total: 69 in, 69 out
```

The orders are still right, because writing a partition again changes nothing. `recover: "repeat"` says so. Leave it out for a write that is not safe to repeat, and see example 4.

The same on Ursula:

```bash
node backfill/run.ts $PARADE_URSULA_URL
```

```text
worker 1: SIGKILL during convert
worker 2: finished
plan: needed 1, ran 1
read: needed 4, ran 4
convert: needed 4, ran 5
write: needed 4, ran 4
orders: 12 in, 12 out
total: 69 in, 69 out
```

And with a Rust worker that carries on where TypeScript stopped. Build it in `packages/rs` with `cargo build --all-features --example backfill`, and set `PARADE_RUST_BACKFILL` to `target/debug/examples/backfill` there:

```bash
node backfill/run.ts $PARADE_POSTGRES_URL --rust $PARADE_RUST_BACKFILL
```

```text
worker 1: SIGKILL during convert
worker 2: finished with Rust
plan: needed 1, ran 1
read: needed 4, ran 4
convert: needed 4, ran 5
write: needed 4, ran 4
orders: 12 in, 12 out
total: 69 in, 69 out
```

- **Without Parade:** a table has a row per partition, and workers claim rows and mark them as done. For one worker and quick partitions, that is enough.
- **Where that gets difficult:** a claim must end when its worker dies, but not when it is only slow. A worker that wakes up late must not overwrite the claim of another. Partitions with several steps need a column per step, and something has to notice when the last one is done.
- **What Parade does:** it hands out the partitions, takes them back from silent workers, saves each step, and continues the lead once all are done.
- **What stays yours:** the size of a partition, a write that can safely repeat, and the check of the totals. Orders that change during the backfill need [writes to both places](https://stripe.com/blog/online-migrations).

_Based on [Google's account of data pipelines](https://sre.google/sre-book/data-processing-pipelines/), where one stuck part made people restart all of them from the beginning._

## 3. Investigate an incident

Orders began to fail at 14:02. The folder `investigate/telemetry` has the logs. A lead asks two investigators, about the server logs and about the traces. What they find raises new questions, so the lead asks about the database, and then about a release. The investigator of the server logs has helpers too, one per server.

```bash
node investigate/run.ts
```

```text
server 1 stopped after 1 model call
asked:
  logs + traces
  database
  deploys
evidence:
  13:58:00 orders-db connections 31 of 50
  14:02:05 release 812 orders "Tidy the pool settings" pool.max 50 -> 5
  14:02:12 orders-db connections 5 of 5, limit changed by release 812
  14:02:30 orders-db connections 5 of 5, 48 waiting
  14:02:31 500 GET /orders "no free connection to orders-db"
  14:02:33 500 POST /orders "no free connection to orders-db"
  14:02:40 500 GET /orders "no free connection to orders-db"
missing:
  traces: Step 0 took longer than 300 ms.
model calls: 3, budget used: 17
```

**The failure:** the tracing service never answers. After three tries with a time limit, that investigator fails, and the lead reports the gap instead of hiding it. The first server also stops after one answer, when nobody knows yet what else will be asked.

**The recovery:** the second server carries on. Three questions had an answer, and the model was called three times. Compare the evidence with `investigate/telemetry`. To follow another cause, change `release 812` to `release 811` in `database.txt` there, and run it again.

- **Without Parade:** a loop asks questions with `Promise.allSettled` and a timeout until none are left. For a short investigation, that is enough.
- **Where that gets difficult:** a long one that dies has to start over. Saving it is harder than for a backfill, because there is no list of the work: it is a growing tree, and what comes next depends on what the model said before.
- **What Parade does:** it saves every answer, rebuilds the lead's place in the tree from them, ends work that hangs, and returns failures next to results. One budget covers the whole tree.
- **What stays yours:** which questions to ask, when to stop, and whether the evidence proves the cause. An agent that always finds another question runs until the budget is spent.

This one keeps its state in memory, and both servers are in one process. Example 2 has real processes.

_Based on [Anthropic's research system](https://www.anthropic.com/engineering/multi-agent-research-system), where a lead delegates to other agents, and a failure must not restart everything. They describe research on the web. The incident is ours._

## 4. Provision databases

Five teams need a database cluster. The cloud starts a new one for every request that it accepts, and does not always say so. If Paris is full, Oslo will do.

```bash
node provision.ts
```

```text
server 1 stopped, payroll waits for a person
orders: created in paris
search: created in oslo
billing: created in paris
ledger: unknown in paris, so it stops
payroll: created in paris
clusters: orders 1, search 1, billing 1, ledger 1, payroll 1
operator finds: ledger
click: succeeded, clusters: 1
second click: succeeded, clusters: 1
same form, other region: failed, clusters: 1
```

**The failures,** and what the agent does:

| Cluster   | What happens                                         | Status      | Next                                      |
| --------- | ---------------------------------------------------- | ----------- | ----------------------------------------- |
| `search`  | Paris refuses, so there is certainly no cluster      | `failed`    | Asks for one in Oslo                      |
| `billing` | The reply is lost, but the cloud lists the cluster   | `succeeded` | Nothing                                   |
| `ledger`  | The reply is lost, and the cloud doesn't list it yet | `unknown`   | Stops, because Oslo could be a second one |
| `payroll` | It needs a person's yes, and the server stops        | `succeeded` | Another server carries on after the yes   |

**The recovery:** the line `clusters` counts what the cloud has: one of each. For `ledger`, the operator looks again by the tag of the request. If it is there, the work is done. If not, the request can still arrive, so wait and look again before you start a new run.

The last three lines are the same action behind a button, without a swarm. A second click gets the saved result. The same key with another region is refused.

- **Without Parade:** a loop tries the next region after an error. In this fixture, that makes two clusters for `billing` and two for `ledger`.
- **Where that gets difficult:** the code has to tell a refusal from silence, save the key before it calls, look up the result after a crash too, and remember what nobody could find out.
- **What Parade does:** it saves the key and the input before it calls, runs your lookup after a lost reply, never turns `unknown` into `failed`, and lists what a person has to check.
- **What stays yours:** knowing which errors prove that nothing happened, a lookup, and the operator. Parade can't promise that something outside happens exactly once.

_Based on [Stripe's article about idempotency](https://stripe.com/blog/idempotency): a connection can break after the call succeeded. The clusters are ours._

## What each one covers

The examples show why you would use Parade. The documentation covers the rest.

| Feature                                  | Example | More                                                                       |
| ---------------------------------------- | ------- | -------------------------------------------------------------------------- |
| Delegate and join                        | 1–4     | [Write an agent](https://parade.method.computer/write-an-agent)            |
| Several workers                          | 2       | [Run workers](https://parade.method.computer/run-workers)                  |
| Budget                                   | 1       | [Set a budget](https://parade.method.computer/run-workers#set-a-budget)    |
| Time limits and retries                  | 1, 3    | [Failed steps](https://parade.method.computer/write-an-agent#failed-steps) |
| Approval                                 | 1, 4    | [Ask a person](https://parade.method.computer/ask-a-person)                |
| Keys: repeats and conflicts              | 1, 4    | [Choose a key](https://parade.method.computer/keys)                        |
| Recovery: repeat, look up, leave unknown | 2, 4    | [Recover from crashes](https://parade.method.computer/crashes)             |
| Actions without a swarm                  | 4       | [Handle the result](https://parade.method.computer/results)                |
| Postgres, Ursula, Rust                   | 2       | [Rust](https://parade.method.computer/rust)                                |

Only documentation and tests cover refused permissions and input, cancelling, a late or outdated approval, an undo that fails, and results of single actions in Postgres.
