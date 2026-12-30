# Compare two builds of a coding agent

Run these commands in `packages/ts/examples` with Node.js 22.18 or later. Run `npm install` there first. The examples use the published Parade version pinned in `package.json`.

## Check the failure cases

| Command                    | What to check                                                                                                                                                                                |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node eval/run.mjs`        | The candidate gains two passes on one issue and loses one on another. Submitting the same run twice still starts only 12 solves.                                                             |
| `node eval/run.mjs outage` | The grader throws on three attempts for one patch. A missing verdict withholds the score.                                                                                                    |
| `node eval/run.mjs crash`  | A worker dies during grading. Its replacement reuses the saved patch. Requires `PARADE_POSTGRES_URL` pointing to a disposable database. Each run leaves an isolated schema in that database. |
| `node eval/load.mjs`       | Four in-process workers exchange and verify 3,000 trial references in memory.                                                                                                                |

These checks use synthetic verdicts. The kill test sends SIGKILL to a child process on the same host, after the solve result has been saved. No external model accounts are involved.

## Run the matrix across processes

Create [the two Parade tables](https://parade.method.computer/postgres#create-the-tables) in a fresh Postgres database. Export the same `PARADE_POSTGRES_URL` in every terminal. Use a dedicated database or schema for each distinct runner implementation. Workers with the same agent names can claim each other’s tasks.

Generate a manifest once. It describes 500 issue IDs, two builds, three trials per pair, a budget of 9,600 units, 60 concurrent solves, 15 concurrent grades and 30 task slots per worker.

```sh
node eval/load.mjs --manifest > matrix.json
```

Start this command in each of four terminals. The optional log assumes a shared local filesystem. Use a fresh file for each new campaign.

```sh
EVAL_LOG=attempts.log node eval/compare.mjs work matrix.json eval/probe.mjs
```

Submit from another terminal. The command waits for the terminal result. Send SIGTERM to drain a worker.

```sh
node eval/compare.mjs submit matrix.json eval/probe.mjs > report.json
```

The probe echoes trial identifiers as artifact references and checks that the grader receives the matching reference. Its scores have no predictive value. With no retries the log contains 6,000 lines and the run spends 9,000 units. Resubmit the identical command after a lost connection to retrieve the existing result. For a fresh comparison, use a new `runId`.

## Estimate capacity for 3,000 trials

Two builds × 500 issues × three attempts gives 3,000 trials.

Assume each agent takes 18 minutes to produce a patch and each test suite takes two minutes. Running one trial at a time takes **1,000 hours**, or 41 days and 16 hours.

![Projected schedule with five batches of 600 solves. Each batch takes 18 minutes to solve and eight minutes to grade. The last batch finishes at minute 98.](../../../../apps/docs/evaluation.svg)

With 600 coding slots, five batches finish in 90 minutes. With 150 grading slots, each batch takes four rounds of two minutes to grade. The first four batches finish grading while the next batch runs. The last adds eight minutes.

**98 minutes is a capacity estimate.** It assumes uniform durations, ready sandboxes, sufficient model quota and enough workers to keep both pools busy. It excludes queueing, retries and startup. With only 100 coding slots, solving alone takes at least nine hours. Parallelism shortens elapsed time while consuming the same total work under these assumptions.

## Connect a real runner

Replace `eval/probe.mjs` on every process with a trusted ES module exporting these two functions. Use the same configuration, worker code and artifact store throughout the run.

- `solve({ issue, build, repeat }, key, signal)` starts or reconnects to one isolated coding job. Return a nonempty string identifying the immutable patch in shared storage. Include the repeat index in your seed or trial identity. Keep grader tests out of the solver’s checkout.
- `grade({ issue, build, repeat }, patch, key, signal)` checks out the same pinned base in a fresh sandbox, applies the saved patch and runs the held-out tests. Return true for a pass and false for a completed failure. Throw if the environment failed to produce a verdict. Validate the patch reference before fetching it.

Use distinct runner keys such as `solve/${key}` and `grade/${key}`. The key identifies the trial within this installation. A retry after a lost response must find the original job. Persist patches outside worker disks, propagate cancellation signals and isolate untrusted code from the worker and database. Parade supplies neither a sandbox nor a model client.

Replace the issue IDs with an immutable test set and the build labels with pinned agent versions. Keep the environment, resource limits and grading policy consistent. The step timeout is in milliseconds. Set it above the longest solve. Size worker concurrency for both active and queued steps. A step waiting for a shared slot occupies a worker slot.

The submitter writes JSON with every trial, the run’s spend and a summary. If any verdict is missing it exits with code 1 and lists the missing trials instead of publishing scores. Inspect the per-issue drops before drawing conclusions. One lost pass is a reason to investigate, not statistical evidence by itself.
