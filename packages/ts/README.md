<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/mthdOS/parade/main/apps/docs/header-dark.svg">
  <img src="https://raw.githubusercontent.com/mthdOS/parade/main/apps/docs/header-light.svg" alt="Parade, the agent framework by Method Computer. Beside it, four servers share one job. Each has a quarter of a disc, with a small robot on it.">
</picture>
<br><br>

**Parade is a TypeScript framework for running agent swarms across machines.**

Split a job into tasks, give them a shared budget and limit how many can use each resource at once. Workers save completed steps so a replacement can continue from the last saved result.

[Documentation](https://parade.method.computer) · [Quickstart](https://parade.method.computer/quickstart) · [Swarms API](https://parade.method.computer/swarms-api) · [Runnable example](https://github.com/mthdOS/parade/tree/main/packages/ts/examples/eval)

```sh
npm install @mthd/parade
```

Requires Node.js 22 or later. You supply the agents, compute and storage.

## Would you ship the new coding agent?

Your team changed how its coding agent searches a repository. It fixes more issues overall, but now it sometimes removes a timeout that the previous build preserved. Which other fixes did you lose?

Run both builds on the same 500 issues, three times each. That’s **3,000 coding sessions**, each with its own checkout, patch and test run. Compare the results issue by issue. If a grader goes offline, keep its patch and withhold the comparison until the missing results are in.

[Anthropic describes why agent teams repeat trials](https://www.anthropic.com/research/demystifying-evals-for-ai-agents). The [SWE-bench evaluation guide](https://www.swebench.com/SWE-bench/guides/evaluation/) distinguishes a patch that fails its tests from a test environment that never produced a verdict.

### Can the results be ready in two hours?

Assume each agent takes 18 minutes to produce a patch and each test suite takes two minutes. Running one trial at a time takes **1,000 hours**, or 41 days and 16 hours.

![Projected schedule with five batches of 600 solves. Each batch takes 18 minutes to solve and eight minutes to grade. The last batch finishes at minute 98.](https://raw.githubusercontent.com/mthdOS/parade/main/apps/docs/evaluation.svg)

With 600 coding slots, five batches finish in 90 minutes. With 150 grading slots, each batch takes four rounds of two minutes to grade. The first four batches finish grading while the next batch runs. The last adds eight minutes.

**98 minutes is a capacity estimate.** It assumes uniform durations, ready sandboxes, sufficient model quota and enough workers to keep both pools busy. It excludes queueing, retries and startup. With only 100 coding slots, solving alone takes at least nine hours. Parallelism shortens elapsed time while consuming the same total work under these assumptions.

### Save the patch before grading

The [evaluation agent](https://github.com/mthdOS/parade/blob/main/packages/ts/examples/eval/campaign.mjs) delegates one task for each issue, build and repetition. The two steps use separate [shared limits](https://parade.method.computer/write-an-agent#limit-calls-to-a-model). A slow grader occupies a grading slot and frees the coding slot for another trial.

```js
const trial = agent({
  name: "trial",
  input: trialInput,
  run: async (input, task) => {
    const key = `${task.runId}/${task.id}`;
    const patch = await task.step(
      "solve",
      async () => patchRef.parse(await runner.solve(input, key, task.signal)),
      { needs: ["solvers"] },
    );
    return task.step(
      "grade",
      async () => verdict.parse(await runner.grade(input, patch, key, task.signal)),
      { needs: ["graders"] },
    );
  },
});
```

`solve` returns a reference to an immutable patch in shared storage. If the worker dies during grading, another worker restarts the task, reads the saved reference and grades the same patch. Generating a different patch would change the experiment.

If a worker dies **before** saving a result, its callback can run again. Use the trial key and step name to reconnect to an existing job in your runner. A completed test failure returns `false`. A missing verdict throws. After retries are exhausted the comparison stays incomplete.

### What we verified

| Check | Result |
| --- | --- |
| 500 issues × 2 builds × 3 trials | Four local worker processes shared Postgres and completed 3,000 solve steps and 3,000 grade steps. |
| Worker killed while grading | 12 solves, 13 grade attempts. No second solve for the interrupted trial. |
| Grader unavailable through all retries | One trial remained ungraded. The report withheld both scores. |

These checks used test adapters. They exercised scheduling, storage and recovery without calling a model or running 3,000 sandboxes.

### Run the example

From [`packages/ts/examples`](https://github.com/mthdOS/parade/tree/main/packages/ts/examples) with Node.js 22.18 or later, run the small comparison with fixed verdicts.

```sh
npm install
node eval/run.mjs
```

```text
stable 4/6 | next 5/6
Review preserve-timeout: 3/3 -> 2/3
Solves: 12 | Grades: 12 | Budget: 36/48
```

The candidate gained two passes on one issue and lost one on another. The report flags that loss for investigation. Three trials alone cannot establish a regression.

Run `node eval/load.mjs` to check the full task count in memory. The [worker and submitter guide](https://github.com/mthdOS/parade/tree/main/packages/ts/examples/eval) covers connecting your own runner, restarting a comparison and testing a worker crash with Postgres.

## Operating a swarm

- [Size the worker pool](https://parade.method.computer/run-workers) and set timeouts for the longest step. The default ten-minute timeout is too short for the example above.
- [Share progress in Postgres](https://parade.method.computer/postgres) or [Ursula](https://parade.method.computer/ursula). Each process needs access to the same artifact store.
- [Set a budget](https://parade.method.computer/run-workers#set-a-budget) for the entire run. At default costs the matrix spends 3,000 units on delegation and 6,000 on steps before retries.
- [Require approval](https://parade.method.computer/ask-a-person#ask-from-a-swarm) before an agent takes an external action such as promoting a build.

To work on Parade itself, see the [development guide](https://github.com/mthdOS/parade/blob/main/docs/playbooks/development.md).

## License

[FSL-1.1-ALv2](https://github.com/mthdOS/parade/blob/main/LICENSE). You can use Parade in your own products, including commercial ones, but not to build a competing product. Each version becomes Apache 2.0 two years after its release.
