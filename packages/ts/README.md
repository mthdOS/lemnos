<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/mthdOS/parade/main/apps/docs/header-dark.svg">
  <img src="https://raw.githubusercontent.com/mthdOS/parade/main/apps/docs/header-light.svg" alt="Parade, the agent framework by Method Computer. Beside it, four servers share one job. Each has a quarter of a disc, with a small robot on it.">
</picture>
<br><br>

**Parade is a TypeScript framework for running agent swarms on your own infrastructure.**

An agent is a function that can delegate work to other agents. Workers pick up those tasks and save the result of each completed step. With shared, durable storage, another worker can restart an interrupted task and reuse the saved results.

You supply the model client, tools and application code. Parade coordinates the workers, tracks a budget for each run and checks permissions before an agent takes an action.

## Install

Use Node.js 22 or later. This example uses Zod to validate inputs.

```sh
npm install @mthd/parade zod
```

## See what runs twice

A library is removing `parse()`. A lead agent asks a checker to inspect each package that uses the library. The first check of `web` fails after the worker reads its source. On retry, the worker reuses that read.

Save this as `check.mjs`. The source files are strings and the check is a substring search, so you can run it without a database or model account.

```js
import { agent, createSwarm, memoryStreams } from "@mthd/parade";
import { z } from "zod";

const source = { api: "dates.fromISO(text)", web: "dates.parse(text)" };
let reads = 0;
let checks = 0;
let failOnce = true;

const checkerInput = z.enum(["api", "web"]);
const checker = agent({
  name: "checker",
  input: checkerInput,
  run: async (name, task) => {
    const code = await task.step("read", () => {
      reads++;
      return source[name];
    });
    return task.step("check", () => {
      checks++;
      if (name === "web" && failOnce) {
        failOnce = false;
        throw new Error("Test runner stopped");
      }
      return code.includes("parse(") ? name : null;
    });
  },
});

const lead = agent({
  name: "lead",
  input: z.array(checkerInput),
  run: async (packages, task) => {
    const reports = await task.delegate(checker, packages);
    for (const report of reports) {
      if (report.status === "failed") return "blocked: check failed";
      if (report.result !== null) return `blocked: ${report.result} uses parse()`;
    }
    return "ready";
  },
});

const swarm = createSwarm({ agents: [lead, checker], streams: memoryStreams() });
const worker = swarm.work();

try {
  const run = await swarm.start(lead, {
    runId: "remove-parse",
    principalId: "release_bot",
    input: ["api", "web"],
    budget: 10,
  });
  const outcome = await run.outcome();
  if (outcome.status === "failed") throw new Error(outcome.error.message);
  console.log(outcome.result);
  console.log({ reads, checks, spent: outcome.spent });
} finally {
  await worker.stop();
}
```

Run `node check.mjs`.

```text
blocked: web uses parse()
{ reads: 2, checks: 3, spent: 7 }
```

The worker restarts the checker for `web`. Its `read` step returns the saved source. Only `check` runs twice. The run spends seven units on two delegated tasks, two reads and three check attempts.

The run succeeded, but the lead blocked the release because `web` still calls `parse()`. Change that call to `fromISO()` and run the file again to see `ready`.

## Run across machines

- **Share progress.** The example loses its state when the process exits. Connect [workers](https://parade.method.computer/run-workers) to the same [Postgres](https://parade.method.computer/postgres) or [Ursula](https://parade.method.computer/ursula) streams to resume after a restart.
- **Limit model calls.** A budget caps work in one run. [Shared limits](https://parade.method.computer/write-an-agent#limit-calls-to-a-model) control how many steps can call a model at once and how often they start across all runs.
- **Publish safely.** A step can repeat if the worker stops before saving its result. Use [`task.act()`](https://parade.method.computer/write-an-action) to publish with authorization and optional approval. Pass the idempotency key to the registry if it supports one. If the response is lost, [resolve an `unknown` outcome](https://parade.method.computer/crashes) before retrying.

## Documentation

- [Quickstart](https://parade.method.computer/quickstart) walks through a migration where agents edit code, test their changes and request approval to release.
- [Examples](https://github.com/mthdOS/parade/tree/main/packages/ts/examples) include a backfill that survives a worker crash and an incident investigation that discovers new tasks as it runs.
- [Swarms API](https://parade.method.computer/swarms-api) covers agents, tasks, workers and runs.
- [Actions API](https://parade.method.computer/actions-api) covers capabilities and standalone execution with `createParade()`.
- [Deployment checklist](https://parade.method.computer/checklist) covers storage, retries and recovery.

To work on Parade itself, see the [development guide](https://github.com/mthdOS/parade/blob/main/docs/playbooks/development.md).

## License

[FSL-1.1-ALv2](https://github.com/mthdOS/parade/blob/main/LICENSE). You can use Parade in your own products, including commercial ones, but not to build a competing product. Each version becomes Apache 2.0 two years after its release.
