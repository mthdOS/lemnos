<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/mthdOS/parade/main/apps/docs/header-dark.svg">
  <img src="https://raw.githubusercontent.com/mthdOS/parade/main/apps/docs/header-light.svg" alt="Parade, the agent framework by Method Computer. Beside it, four servers share one job. Each has a quarter of a disc, with a small robot on it.">
</picture>
<br><br>

**Parade is a TypeScript framework for running agent swarms on your own infrastructure.**

Agents delegate tasks to one another. Workers claim those tasks and save the result of each completed step. With shared storage, another worker can resume an interrupted task. All workers can share a limit on calls to the same model.

[Documentation](https://parade.method.computer) · [Quickstart](https://parade.method.computer/quickstart) · [Examples](https://github.com/mthdOS/parade/tree/main/packages/ts/examples)

## Install

Use Node.js 22 or later. This example uses Zod for input validation.

```sh
npm install @mthd/parade zod
```

## Migrating 1,000 repositories

Your platform team is upgrading an HTTP client. The new version takes timeouts in milliseconds. A service that used to wait five seconds must now pass `timeoutMs: 5000`. A patch that passes `5` can compile and still break the service.

You want agents to update all 1,000 repositories. They share a model quota. If a test catches a bad patch, the agent should use the failure to revise it. If the test runner disconnects, you want to rerun the test without paying for another patch.

[Stripe’s coding agents](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents) get at most two rounds of CI per task. This example applies that rule to a simulated migration. It runs four Parade workers in one process and uses local functions in place of a model and CI.

### Define the migration

Save the following blocks in `rollout.mjs`, or use the [complete example](https://github.com/mthdOS/parade/blob/main/packages/ts/examples/rollout.mjs).

Give each repository its own task. Save the edit and the test as separate steps so each can be retried independently.

```js
import { agent, createSwarm, memoryStreams } from "@mthd/parade";
import { z } from "zod";

const migrate = agent({
  name: "migrate",
  input: z.string(),
  run: async (repo, task) => {
    let failure = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const patch = await task.step("edit", () => propose(repo, failure), {
        needs: ["model"],
      });
      failure = await task.step("test", () => test(repo, patch));
      if (failure === null) return "passed";
    }
    return "review";
  },
});
```

### Distribute the work

The lead delegates one task per repository. `delegate()` waits for every task and returns the outcomes in input order. A failed task or a patch that still fails its tests goes on the review list.

```js
const lead = agent({
  name: "lead",
  input: z.array(z.string()),
  run: async (repos, task) => {
    const results = await task.delegate(migrate, repos);
    return repos.filter((_, i) => {
      const result = results[i];
      return result.status === "failed" || result.result !== "passed";
    });
  },
});
```

<details>
<summary>Local model and CI functions for rollout.mjs (include this block)</summary>

The model returns a timeout setting. The test checks its value and whether the client supports it. The counters record how often the functions actually run.

```js
let edits = 0;
let tests = 0;
let interrupt = true;
let active = 0;
let peak = 0;

async function propose(repo, failure) {
  edits++;
  active++;
  peak = Math.max(peak, active);
  await new Promise((resolve) => setImmediate(resolve));
  active--;
  if (repo === "billing" && !failure) return { timeoutMs: 5 };
  return { timeoutMs: 5000 };
}

function test(repo, patch) {
  tests++;
  if (repo === "search" && interrupt) {
    interrupt = false;
    throw new Error("Lost connection to CI");
  }
  if (patch.timeoutMs !== 5000) return "Expected a five-second timeout";
  if (repo === "mobile") return "Client version does not support timeoutMs";
  return null;
}
```

</details>

### Start four workers

Each worker can run ten tasks at a time. Only the edit step requests a model slot, so all four workers together can run up to five edits at once. Tests use no model slots.

```js
const swarm = createSwarm({
  agents: [lead, migrate],
  streams: memoryStreams(),
  limits: { model: { calls: 5 } },
});
const workers = Array.from({ length: 4 }, () => swarm.work({ concurrency: 10 }));

try {
  const services = Array.from({ length: 997 }, (_, i) => `service-${i}`);
  const run = await swarm.start(lead, {
    runId: "timeouts-v2",
    principalId: "platform-team",
    budget: 4000,
    input: ["billing", "search", "mobile", ...services],
  });
  const outcome = await run.outcome();
  if (outcome.status === "failed") throw outcome.error;
  console.log("Needs review:", outcome.result);
  console.log({ edits, tests, peak, spent: outcome.spent });
} finally {
  await Promise.all(workers.map((worker) => worker.stop()));
}
```

Run `node rollout.mjs`.

```text
Needs review: [ 'mobile' ]
{ edits: 1002, tests: 1003, peak: 5, spent: 3005 }
```

### What ran again?

Of the 1,000 repositories, 997 passed on the first attempt. Three took different paths.

| Repository | Edits | Tests | Outcome |
| --- | ---: | ---: | --- |
| `billing` | 2 | 2 | The first patch set a five-millisecond timeout. The test returned a failure and the agent corrected the value. |
| `search` | 1 | 2 | The test runner disconnected. Parade restarted the task, returned the saved patch and ran the test again. |
| `mobile` | 2 | 2 | The installed client lacks the new option. Both patches failed, so the lead flagged the repository for review. |

The distinction is in `test()`. Returning a failure gives the agent feedback for its next edit. Throwing an uncaught error makes Parade retry the interrupted step.

### Control cost and concurrency

The run spent 3,005 units on 1,000 delegated tasks, 1,002 edits and 1,003 test attempts. Each costs one unit by default. Reusing a saved result costs nothing. Set a step’s [cost](https://parade.method.computer/run-workers#set-a-budget) to account for more expensive work.

`peak` measures simultaneous model calls. Change `calls: 5` to `calls: 2` and rerun the file. The peak drops to two while the number of edits stays the same. Use [`perSecond`](https://parade.method.computer/write-an-agent#limit-calls-to-a-model) to limit how often calls start.

## Run on multiple machines

- **Share progress.** `memoryStreams()` loses the run when the process exits. Connect workers to the same [Postgres](https://parade.method.computer/postgres) or [Ursula](https://parade.method.computer/ursula) streams. The [backfill example](https://github.com/mthdOS/parade/tree/main/packages/ts/examples#2-recover-a-backfill) kills a worker and counts which steps its replacement repeats.
- **Keep retries reproducible.** Pin each repository to a commit. Store the patch or a durable reference to it as the edit result. A replacement worker needs access to the same revision and patch. Code between steps runs again.
- **Handle external writes.** Use [`task.act()`](https://parade.method.computer/write-an-action) to open a pull request with authorization and optional approval. If the Git host accepts the request but the worker loses the response, [check whether the pull request exists](https://parade.method.computer/crashes) before trying again.

## Documentation

- [Quickstart](https://parade.method.computer/quickstart) walks through a migration where agents edit code, test their changes and request approval to release.
- [Examples](https://github.com/mthdOS/parade/tree/main/packages/ts/examples) include a backfill that survives a worker crash and an incident investigation that discovers new tasks as it runs.
- [Swarms API](https://parade.method.computer/swarms-api) covers agents, tasks, workers and runs.
- [Actions API](https://parade.method.computer/actions-api) covers capabilities and standalone execution with `createParade()`.
- [Deployment checklist](https://parade.method.computer/checklist) covers storage, retries and recovery.

To work on Parade itself, see the [development guide](https://github.com/mthdOS/parade/blob/main/docs/playbooks/development.md).

## License

[FSL-1.1-ALv2](https://github.com/mthdOS/parade/blob/main/LICENSE). You can use Parade in your own products, including commercial ones, but not to build a competing product. Each version becomes Apache 2.0 two years after its release.
