# Examples

Four programs, each around one production job. They run on fixtures and need no accounts. The decisions that a model would make are short functions, so every run prints the same.

```sh
npm install # In this folder, with Node.js 22.18 or newer.
```

`bun run examples:check` in `packages/ts` installs this folder from scratch, runs every command below, and compares what it prints. It skips a command if its server is not set.

## 1. Upgrade a library, and release only if nothing breaks

A library drops two functions, and three of four packages use them. A lead chooses the packages to check. A checker per package fixes the code, or decides that a person has to. One missing answer blocks the release.

```bash
node upgrade.mjs
```

```text
{
  decision: 'blocked',
  changes: { api: 'dates.fromISO(text)', web: 'dates.fromISO(query)' },
  blocked: [ 'billing: legacyNow has no replacement' ]
}
{ reads: 3, tests: 6, releases: 0 } budget used: 16
```

**The failure:** the test runner crashes once, for `web`. Only that step runs again: six test runs instead of five, but still three reads.

**The recovery:** fix `billing` in the file, or with this command. The lead now leaves `billing` out, and releases once, even though CI sends the job twice.

```bash
sed 's/legacyNow()/now()/' upgrade.mjs > fixed.mjs && node fixed.mjs
```

```text
{
  decision: 'released',
  changes: { api: 'dates.fromISO(text)', web: 'dates.fromISO(query)' },
  blocked: []
}
{ reads: 2, tests: 5, releases: 1 } budget used: 13
```

**The limit:** all agents of a run share its budget. With less than they need, the run stops and releases nothing.

```bash
sed 's/legacyNow()/now()/; s/budget: 50/budget: 12/' upgrade.mjs > poor.mjs && node poor.mjs
```

```text
The run's budget is spent: 12 of 12 used, and this step needs 1.
{ reads: 2, tests: 5, releases: 0 } budget used: 12
```

## 2. Carry on with a backfill after a crash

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

The orders are still right because writing a partition again changes nothing. `recover: "repeat"` says so. Leave it out for a write that is not safe to repeat, and see example 4.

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

## 3. Roll out in stages, and wait for a person

Three versions get 1%, 10%, and then all of the traffic. The agent measures errors after each stage and goes back to 0% if it has to. The last stage needs a yes. The server that asked stops, and another one continues when the answers arrive.

```bash
node rollout.ts
```

```text
server 1 stopped, waiting for a person: 2.1.0, 2.3.0
ana on 2.1.0: yes (counts: yes)
ben on 2.1.0: no (counts: yes)
ben on 2.3.0: no (counts: no)
2.1.0: live at 100%, shares: 1, 10, 100
2.2.0: back to 0% (8% errors at 1%), shares: 1, 0
2.3.0: back to 0% (rejected at 100%), shares: 1, 10, 0
probes: 7
```

**The failure:** the first probe never answers. The time limit ends it and the step runs again, so there are seven probes for six stages.

**The recovery:** no stage runs twice on the second server. Ben's late no does not undo Ana's yes.

This one keeps its state in memory, and both servers are in one process. Example 2 shows real processes.

## 4. Publish to a registry that may not answer

A registry never replaces a version. If a reply is lost, the package may or may not be there, and a second upload is refused either way. The number after each status counts the uploads that this request caused.

```bash
node publish.ts
```

```text
first try: succeeded, uploads: 1
the job runs again: succeeded, uploads: 0
same key, other contents: failed, uploads: 0
same key, other user: failed, uploads: 1
a fork: denied, uploads: 0
a major version: rejected, uploads: 0
cancelled before: cancelled, uploads: 0
cancelled during: unknown, uploads: 1
no reply: unknown, uploads: 1
no reply, runs again: unknown, uploads: 0
no version: InvalidInputError
operator finds: slow@1.0.0-rc.1
money@3.1.0: succeeded
cut@3.1.0: succeeded
lost@3.1.0: unknown
dates@1.0.1: failed
uploads: 4
operator checks release-7/0.0.2/0: not in the registry
```

- **`failed` or `unknown`?** The registry's refusal proves that this upload changed nothing, so the code throws `knownFailure()`. A lost reply proves nothing.
- **The scope of a key:** another user with the same key is a new request. Only the registry stops that one.
- **In a swarm,** `recover` asks the registry. It finds `cut`, whose reply was lost, and does not find `lost`. It never uploads again.
- **What the operator does with `unknown`:** look in the registry. If the version is there, the work is done. If not, wait, because a slow upload can still arrive, and look again before starting a new run.

With Postgres, results survive a restart, and the operator can record what they found:

```bash
node publish.ts $PARADE_POSTGRES_URL | grep 'no reply'
```

```text
no reply: unknown, uploads: 1
no reply, runs again: unknown, uploads: 0
no reply, after the operator: succeeded, uploads: 0
```

## When you don't need Parade

If one process can do the job in seconds, and doing all of it again is harmless, use `Promise.all`. Example 1 without its release would be such a job. Parade starts to matter when a repeat is expensive or visible to others, when the work outlives a process, or when a person has to answer.

## Why these four

| Job                | What must be true at the end                  | What it adds                              | Where it goes wrong in practice                                                                                                                                                                                                                         |
| ------------------ | --------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Library upgrade    | No release while a package is broken          | Delegating, joining, a decision, a budget | Rust builds and tests the crates of crates.io with [Crater](https://rustc-dev-guide.rust-lang.org/tests/crater.html) before risky changes. Airbnb moved almost 3,500 test files with [steps and retries per file](https://airbnb.tech/?p=366).          |
| Backfill           | Every order is there once, and totals match   | Crashes, replay, concurrency, Rust        | Google describes pipelines that [start all chunks again](https://sre.google/sre-book/data-processing-pipelines/) after one hangs.                                                                                                                       |
| Rollout            | All traffic only after a yes and good numbers | Order, time limits, approval              | Cloudflare's 2019 outage came from a rule that went out [everywhere at once](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019).                                                                                              |
| Package publishing | Every version is there, or on a list to check | Keys, known failure, `unknown`            | Lerna lost a reply, tried again, and [took the refusal for a failure](https://github.com/lerna/lerna/issues/2259). AWS explains [why one key must mean one request](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/). |

We left out webhook triage, reviewing files in parallel and paying invoices. In one process, a `Map` or `Promise.all` does the first two as well, and the third teaches the same as publishing.

## What each one covers

| Feature                                  | Example | More                                                                                                 |
| ---------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------- |
| Delegate and join                        | 1, 2, 4 | [Write an agent](https://parade.method.computer/write-an-agent)                                      |
| Concurrency, several workers             | 1, 2    | [Run workers](https://parade.method.computer/run-workers)                                            |
| Budget                                   | 1       | [Set a budget](https://parade.method.computer/run-workers#set-a-budget)                              |
| Time limits and retries                  | 1, 3, 4 | [Failed steps](https://parade.method.computer/write-an-agent#failed-steps)                           |
| Input checks and permissions             | 4       | [Write an action](https://parade.method.computer/write-an-action)                                    |
| Approval, rejection, first answer counts | 3, 4    | [Ask a person](https://parade.method.computer/ask-a-person)                                          |
| Cancelling before and during an action   | 4       | [Cancel](https://parade.method.computer/cancel)                                                      |
| Keys: repeats, conflicts, scope          | 1, 4    | [Choose a key](https://parade.method.computer/keys)                                                  |
| Recovery: repeat, look up, leave unknown | 2, 4    | [Recover from crashes](https://parade.method.computer/crashes)                                       |
| Actions without a swarm                  | 4       | [Handle the result](https://parade.method.computer/results)                                          |
| Memory, Postgres, Ursula                 | 1–4     | [Postgres](https://parade.method.computer/postgres), [Ursula](https://parade.method.computer/ursula) |
| Rust and TypeScript in one swarm         | 2       | [Rust](https://parade.method.computer/rust)                                                          |

**Not shown here:** an approval that expires, an approval after the permission was taken away, your own `Streams` or `ExecutionStore`, and a Postgres or Ursula server that restarts. The tests in `packages/ts/tests` and the crash test cover those.
