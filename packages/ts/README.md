# Parade

Parade distributes TypeScript agent tasks across machines and saves completed steps so workers can resume after a crash.

```sh
npm install @mthd/parade
```

Requires Node.js 22+.

## Compare two coding agents

500 issues × 2 builds × 3 attempts = **3,000 trials**. If a grader crashes, another worker can grade the saved patch without rerunning the coding agent.

The [trial agent](https://github.com/mthdOS/parade/blob/main/packages/ts/examples/eval/campaign.mjs) uses separate concurrency limits for each step.

```js
const patch = await task.step("solve", solve, { needs: ["solvers"] });
return task.step("grade", () => grade(patch), { needs: ["graders"] });
```

You supply `solve` and `grade`. The [runnable example](https://github.com/mthdOS/parade/tree/main/packages/ts/examples/eval) uses test doubles.

[Quickstart](https://parade.method.computer/quickstart) · [API reference](https://parade.method.computer/swarms-api) · [License](https://github.com/mthdOS/parade/blob/main/LICENSE)
