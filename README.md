# Parade

Parade distributes TypeScript agent tasks across machines and saves completed steps so workers can resume after a crash.

```sh
npm install @mthd/parade zod
```

## Run 3,000 coding trials

Compare two agent builds on 500 issues, three times each. If a grader crashes, another worker can grade the saved patch without rerunning the coding agent.

Save these blocks together as `eval.mjs` (Node.js 22+). This in-memory example simulates both steps and interrupts the first grading attempt.

### Define a trial

```js
import { agent, createSwarm, memoryStreams } from "@mthd/parade";
import { z } from "zod";

let solves = 0, grades = 0;
const trial = agent({
  name: "trial", input: z.string(),
  run: async (id, task) => {
    const patch = await task.step("solve", () => ({ id, revision: ++solves }));
    return task.step("grade", () => {
      if (++grades === 1) throw new Error("Grader disconnected");
      return patch;
    });
  },
});
```

### Delegate the trials

```js
const trialsFor = issue => ["stable", "next"].flatMap(build =>
  [1, 2, 3].map(attempt => `${issue}/${build}/${attempt}`)
);

const evaluate = agent({
  name: "evaluate", input: z.array(z.number()),
  run: (issues, task) => task.delegate(trial, issues.flatMap(trialsFor)),
});
```

### Run the swarm

```js
const swarm = createSwarm({ agents: [evaluate, trial], streams: memoryStreams() });
const worker = swarm.work();
try {
  const run = await swarm.start(evaluate, {
    runId: "comparison", principalId: "ci", budget: 10000,
    input: Array.from({ length: 500 }, (_, i) => i),
  });
  const outcome = await run.outcome();
  if (outcome.status === "failed") throw outcome.error;
  if (outcome.result.some(r => r.status === "failed")) throw new Error("Incomplete");
  console.log({ solves, grades });
} finally {
  await worker.stop();
}
```

Run `node eval.mjs`. Only grading repeats.

```text
{ solves: 3000, grades: 3001 }
```

Use [Postgres](https://parade.method.computer/postgres) to resume across processes.

[Connect your own runner](https://github.com/mthdOS/parade/tree/main/packages/ts/examples/eval) · [Quickstart](https://parade.method.computer/quickstart) · [API](https://parade.method.computer/swarms-api) · [License](https://github.com/mthdOS/parade/blob/main/LICENSE)
